"""RepoMind ingest worker pipeline."""

import concurrent.futures
import io
import json
import os
import re
import shutil
import tarfile
import tempfile
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlparse

import psycopg
import pypdf
import requests
import voyageai
from dotenv import load_dotenv
from pgvector.psycopg import register_vector

load_dotenv()

MAX_UNPACKED_BYTES = 50 * 1024 * 1024  # 50 MB
MAX_SINGLE_FILE_BYTES = 1024 * 1024  # 1 MB
MAX_UPLOAD_BYTES = 10 * 1024 * 1024  # 10 MB
CHUNK_WINDOW_LINES = 80
CHUNK_OVERLAP_LINES = 10
CHUNK_STEP_LINES = CHUNK_WINDOW_LINES - CHUNK_OVERLAP_LINES  # 70 lines
VOYAGE_MODEL = "voyage-code-3"

MAX_EMBEDDING_TOKENS = 120_000  # voyage-code-3 max tokens per batch
SAFE_EMBEDDING_TOKENS = 110_000  # safe limit with headroom for tokenizer differences

IGNORED_DIRECTORIES = {
    "node_modules",
    ".git",
    "dist",
    "build",
    "vendor",
    ".venv",
    "__pycache__",
    ".next",
    ".turbo",
    "target",
}

IGNORED_EXTENSIONS = {
    # Images
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".ico",
    ".svg",
    # Fonts
    ".woff",
    ".woff2",
    ".ttf",
    ".otf",
    ".eot",
    # Media
    ".mp3",
    ".mp4",
    ".mov",
    ".wav",
    ".webm",
    # Archives
    ".zip",
    ".gz",
    ".tar",
    ".7z",
    ".rar",
    # Lockfiles
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "cargo.lock",
    "poetry.lock",
    "uv.lock",
    # Binaries
    ".exe",
    ".dll",
    ".so",
    ".dylib",
    ".wasm",
    ".bin",
    ".class",
    ".o",
    ".a",
    ".pyc",
}


@dataclass
class CodeChunk:
    path: str
    start_line: int
    end_line: int
    text: str
    anchor_label: str | None = None
    anchor_line: int | None = None


class IngestError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(f"{code}: {message}")
        self.code = code
        self.message = message


def emit_progress_event(stage: str, event: str, **metrics: float) -> None:
    if any(
        not isinstance(value, (int, float)) or isinstance(value, bool)
        for value in metrics.values()
    ):
        raise TypeError("progress metrics must be numeric")

    print(
        json.dumps(
            {
                "type": "repomind_ingest_progress",
                "stage": stage,
                "event": event,
                "metrics": metrics,
            }
        ),
        flush=True,
    )


def _elapsed_ms(started_at: float) -> int:
    return int((time.monotonic() - started_at) * 1000)


def parse_and_validate_github_url(raw_url: str) -> tuple[str, str, str]:
    """
    Validate GitHub repository URL and return (owner, repo, canonical_identity).
    Accepts https://github.com/{owner}/{repo} with optional .git or trailing slash.
    Rejects extra subpaths or non-GitHub hosts.
    """
    if not raw_url or not isinstance(raw_url, str):
        raise IngestError("bad_url", "Repository URL is required.")

    cleaned = raw_url.strip()
    parsed = urlparse(cleaned)

    if parsed.scheme not in ("http", "https") or parsed.netloc.lower() not in (
        "github.com",
        "www.github.com",
    ):
        raise IngestError("bad_url", "Only public GitHub repositories are supported.")

    path = parsed.path.strip("/")
    path = path.removesuffix(".git")

    parts = [p for p in path.split("/") if p]
    if len(parts) != 2:
        raise IngestError(
            "bad_url",
            "URL must match https://github.com/{owner}/{repo} without subdirectories.",
        )

    owner, repo = parts[0], parts[1]
    name_pattern = re.compile(r"^[A-Za-z0-9_.-]+$")
    if not name_pattern.match(owner) or not name_pattern.match(repo):
        raise IngestError("bad_url", "Invalid repository owner or name.")

    identity = f"{owner.lower()}/{repo.lower()}"
    return owner, repo, identity


def resolve_repo_snapshot(owner: str, repo: str) -> tuple[str, str | None]:
    """Resolve the default branch and its head commit SHA for a repository.

    Returns ``("HEAD", None)`` on any failure so callers can fall back to
    downloading an unpinned tarball.
    """
    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "RepoMind",
    }
    github_token = os.getenv("GITHUB_TOKEN")
    if github_token:
        headers["Authorization"] = f"Bearer {github_token}"

    try:
        repo_response = requests.get(
            f"https://api.github.com/repos/{owner}/{repo}",
            headers=headers,
            timeout=10,
        )
        if repo_response.status_code != 200:
            return ("HEAD", None)
        branch = repo_response.json().get("default_branch")
        if not isinstance(branch, str) or not branch:
            return ("HEAD", None)

        commit_response = requests.get(
            f"https://api.github.com/repos/{owner}/{repo}/commits/{branch}",
            headers=headers,
            timeout=10,
        )
        if commit_response.status_code != 200:
            return ("HEAD", None)
        sha = commit_response.json().get("sha")
        if not isinstance(sha, str) or not sha:
            return ("HEAD", None)
    except (requests.RequestException, ValueError, AttributeError, TypeError):
        return ("HEAD", None)

    return (branch, sha)


def download_tarball(
    owner: str, repo: str, destination_path: str, ref: str = "HEAD"
) -> None:
    """Download repository archive tarball from GitHub.

    GitHub's codeload service rejects ``Authorization: Bearer`` tokens for
    public repos (returns 404).  We therefore try an unauthenticated request
    first.  If the repo turns out to be private (404) and a GITHUB_TOKEN is
    available, we retry using the ``token`` auth scheme that codeload accepts.
    """
    tarball_url = f"https://codeload.github.com/{owner}/{repo}/tar.gz/{ref}"
    base_headers = {"User-Agent": "RepoMind"}
    github_token = os.getenv("GITHUB_TOKEN")

    # -- first attempt: no auth (works for every public repo) ----------------
    try:
        response = requests.get(
            tarball_url, headers=base_headers, stream=True, timeout=60,
        )
    except requests.RequestException as err:
        raise IngestError(
            "fetch_failed", f"Failed to connect to GitHub: {err}"
        ) from err

    # -- if 404 and we have a token, retry for private repos -----------------
    if response.status_code == 404 and github_token:
        response.close()
        auth_headers = {
            **base_headers,
            "Authorization": f"token {github_token}",
        }
        try:
            response = requests.get(
                tarball_url, headers=auth_headers, stream=True, timeout=60,
            )
        except requests.RequestException as err:
            raise IngestError(
                "fetch_failed", f"Failed to connect to GitHub: {err}"
            ) from err

    if response.status_code == 404:
        raise IngestError("fetch_failed", "Repository not found or private on GitHub.")
    if response.status_code != 200:
        raise IngestError(
            "fetch_failed",
            f"GitHub returned HTTP status {response.status_code} when downloading tarball.",
        )

    try:
        with open(destination_path, "wb") as f:
            for chunk in response.iter_content(chunk_size=65536):
                if chunk:
                    f.write(chunk)
    except OSError as err:
        raise IngestError(
            "fetch_failed", f"Failed writing tarball to disk: {err}"
        ) from err


def _is_safe_path(extract_dir: str, member_path: str) -> bool:
    """Check if extracted path would escape the extract directory (directory traversal protection)."""
    abs_extract = os.path.abspath(extract_dir)
    abs_member = os.path.abspath(member_path)
    return abs_member.startswith(abs_extract + os.sep) or abs_member == abs_extract


def unpack_and_verify_size(tarball_path: str, extract_dir: str) -> str:
    """
    Unpack tarball and verify total unpacked size does not exceed 50 MB limit.
    Returns the root directory of the unpacked contents.
    """
    try:
        with tarfile.open(tarball_path, "r:gz") as tar:
            total_size = 0
            for member in tar.getmembers():
                total_size += member.size
                if total_size > MAX_UNPACKED_BYTES:
                    raise IngestError(
                        "too_large",
                        "Repository exceeds 50 MB unpacked size limit.",
                    )
                # Manual path traversal check (replaces filter="data" from Python 3.12+)
                member_path = os.path.join(extract_dir, member.name)
                if not _is_safe_path(extract_dir, member_path):
                    raise IngestError(
                        "fetch_failed", f"Archive contains unsafe path: {member.name}"
                    )
            # Try filter="data" (Python 3.12+), fallback for older versions
            try:
                tar.extractall(path=extract_dir, filter="data")
            except TypeError:
                tar.extractall(path=extract_dir)
    except IngestError:
        raise
    except Exception as err:
        raise IngestError(
            "fetch_failed", f"Failed to extract repository archive: {err}"
        ) from err

    entries = os.listdir(extract_dir)
    if not entries:
        raise IngestError("empty_repo", "Repository archive is empty.")

    # Typically GitHub tarballs extract into a single top directory e.g. 'repo-default-branch'
    first_entry = os.path.join(extract_dir, entries[0])
    if os.path.isdir(first_entry) and len(entries) == 1:
        return first_entry
    return extract_dir


def is_ignored_path(relative_path: str) -> bool:
    """Check whether a path or file extension should be ignored."""
    parts = relative_path.replace("\\", "/").split("/")
    for part in parts:
        if part in IGNORED_DIRECTORIES:
            return True

    file_name = parts[-1].lower()
    if file_name in IGNORED_EXTENSIONS:
        return True

    for ext in IGNORED_EXTENSIONS:
        if ext.startswith(".") and file_name.endswith(ext):
            return True

    return False


_HEADING_RE = re.compile(r"^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$")
_MODIFIER_RE = re.compile(
    r"^(?:(?:export|pub(?:lic)?|protected|private|static|async|final|default|abstract|"
    r"internal|extern|sealed|partial|inline|constexpr|friend|virtual|override)\s+)+"
)
_DECLARATION_KEYWORD_RE = re.compile(
    r"^(?:function\b\*?|class|interface|struct|enum|type|trait|impl|mod|def|fn|func|sub|routine|"
    r"module|namespace|const|let|var|val)\b"
)
_DECLARATION_RE = re.compile(
    r"^(?:(?:export|pub(?:lic)?|protected|private|static|async|final|default|abstract|"
    r"internal|extern|sealed|partial|inline|const|constexpr|friend|virtual|override)\s+)*"
    r"(?:function\*?|class|interface|struct|enum|type|trait|impl|mod|def|fn|func|sub|routine|"
    r"module|namespace)\s+([A-Za-z_][A-Za-z0-9_$-]*)\b"
)
_CONST_DECL_RE = re.compile(
    r"^(?:(?:export|pub(?:lic)?|protected|private|static|async|final|default|abstract|"
    r"internal|extern|sealed|partial|inline|constexpr|friend|virtual|override)\s+)*"
    r"(?:const|let|var|val)\s+([A-Za-z_][A-Za-z0-9_$-]*)\b"
)


def _is_blank_line(line: str) -> bool:
    return line.strip() == ""


def _is_markdown_heading_line(line: str) -> bool:
    return _HEADING_RE.match(line.rstrip("\r\n")) is not None


def _is_top_level_declaration_line(line: str) -> bool:
    if line[:1].isspace():
        return False
    stripped = line.strip()
    if not stripped or stripped.startswith(("#", "//", "/*", "*", "<!--", "--")):
        return False
    candidate = _MODIFIER_RE.sub("", stripped)
    return bool(_DECLARATION_KEYWORD_RE.match(candidate))


def _is_boundary_line(line: str) -> bool:
    return (
        _is_blank_line(line)
        or _is_markdown_heading_line(line)
        or _is_top_level_declaration_line(line)
    )


def _line_anchor(line: str) -> tuple[str, int] | None:
    stripped = line.rstrip("\r\n")
    heading = _HEADING_RE.match(stripped)
    if heading:
        label = heading.group(2).strip()
        return (label[:120], 1) if label else None

    if not _is_top_level_declaration_line(line):
        return None

    declaration = stripped.strip()
    decl_match = _DECLARATION_RE.match(declaration) or _CONST_DECL_RE.match(declaration)
    if decl_match:
        return decl_match.group(1)[:120], 1
    return declaration[:120], 1


def _nearest_preceding_anchor(
    anchor_points: list[tuple[int, str] | None], start_idx: int
) -> tuple[str | None, int | None]:
    point = anchor_points[start_idx] if 0 <= start_idx < len(anchor_points) else None
    if point is None:
        return None, None
    line_index, label = point
    return label, line_index + 1


def _choose_boundary_end_index(lines: list[str], proposed_end_idx: int) -> int:
    total_lines = len(lines)
    proposed_end_idx = max(0, min(proposed_end_idx, total_lines))
    window_start = max(0, proposed_end_idx - 5)
    window_end = min(total_lines, proposed_end_idx + 5)
    best_idx: int | None = None
    best_rank = 99
    best_distance = 99

    for idx in range(window_start, window_end + 1):
        if idx <= 0 or idx > total_lines:
            continue
        line = lines[idx - 1]
        if _is_blank_line(line):
            rank = 0
        elif _is_markdown_heading_line(line) or _is_top_level_declaration_line(line):
            rank = 1
        else:
            continue
        distance = abs(idx - proposed_end_idx)
        # Prefer boundary type (blank line, then heading/declaration), then closest index.
        if rank < best_rank or (rank == best_rank and distance < best_distance):
            best_idx = idx
            best_rank = rank
            best_distance = distance

    return proposed_end_idx if best_idx is None else best_idx


def _advance_start_to_boundary(lines: list[str], start_idx: int, max_idx: int) -> int:
    """Move start forward to a natural boundary without going backwards."""
    if start_idx <= 0 or start_idx >= len(lines):
        return start_idx
    limit = min(max_idx, len(lines) - 1)
    idx = start_idx
    while idx <= limit and not _is_boundary_line(lines[idx]):
        idx += 1
    return idx if idx <= limit else start_idx


def _process_file(full_path: str, root_dir: str) -> tuple[str, list[CodeChunk]] | None:
    """Process a single file: read and chunk. Returns (rel_path, chunks) or None."""
    rel_path = os.path.relpath(full_path, root_dir)

    try:
        stat_info = os.stat(full_path)
        if stat_info.st_size > MAX_SINGLE_FILE_BYTES:
            return None
    except OSError:
        return None

    try:
        with open(full_path, "r", encoding="utf-8", errors="strict") as f:
            content = f.read()
    except (UnicodeDecodeError, OSError):
        return None

    file_chunks = chunk_text(rel_path, content)
    if not file_chunks:
        return None

    return (rel_path, file_chunks)


def chunk_text(
    file_path: str, content: str, prefer_boundaries: bool = True
) -> list[CodeChunk]:
    """Split file content into line windows (80 lines, 10 line overlap)."""
    lines = content.splitlines(keepends=True)
    total_lines = len(lines)
    if total_lines == 0:
        return []

    anchor_points: list[tuple[int, str] | None] | None = None
    if prefer_boundaries:
        anchor_points = [None] * total_lines
        current: tuple[int, str] | None = None
        for idx, line in enumerate(lines):
            anchor = _line_anchor(line)
            if anchor is not None:
                label, _ = anchor
                current = (idx, label)
            anchor_points[idx] = current

    chunks: list[CodeChunk] = []
    start_idx = 0

    while start_idx < total_lines:
        proposed_end_idx = min(start_idx + CHUNK_WINDOW_LINES, total_lines)
        if prefer_boundaries and proposed_end_idx < total_lines:
            end_idx = _choose_boundary_end_index(lines, proposed_end_idx)
            if end_idx <= start_idx:
                end_idx = proposed_end_idx
        else:
            end_idx = proposed_end_idx

        chunk_lines = lines[start_idx:end_idx]
        chunk_text_content = "".join(chunk_lines).strip()

        if chunk_text_content:
            anchor_label: str | None = None
            anchor_line: int | None = None
            if anchor_points is not None:
                anchor_label, anchor_line = _nearest_preceding_anchor(
                    anchor_points, start_idx
                )
            chunks.append(
                CodeChunk(
                    path=file_path.replace("\\", "/"),
                    start_line=start_idx + 1,
                    end_line=end_idx,
                    text=chunk_text_content,
                    anchor_label=anchor_label,
                    anchor_line=anchor_line,
                )
            )

        if end_idx == total_lines:
            break

        next_start_idx = end_idx - CHUNK_OVERLAP_LINES
        if next_start_idx <= start_idx:
            next_start_idx = start_idx + 1

        if prefer_boundaries:
            # Move forward to nearest blank/heading/declaration boundary, never backward.
            next_start_idx = _advance_start_to_boundary(
                lines, next_start_idx, end_idx - 1
            )
            if next_start_idx <= start_idx:
                next_start_idx = min(start_idx + 1, total_lines)

        start_idx = next_start_idx

    return chunks


def extract_pdf_chunks(filename: str, pdf_bytes: bytes) -> list[CodeChunk]:
    """
    Extract text chunks per page from PDF bytes using pypdf.
    Synthesizes line numbers per page, creating 80-line chunks with 10-line overlap.
    """
    if not pdf_bytes:
        raise IngestError("empty_file", "PDF file data is empty.")

    try:
        reader = pypdf.PdfReader(io.BytesIO(pdf_bytes))
    except Exception as err:
        raise IngestError("unreadable_pdf", f"Failed to parse PDF: {err}") from err

    if reader.is_encrypted:
        try:
            decrypt_result = reader.decrypt("")
            if decrypt_result == pypdf.errors.PasswordType.NOT_DECRYPTED:
                raise IngestError(
                    "unreadable_pdf",
                    "PDF is password protected and cannot be read.",
                )
        except IngestError:
            raise
        except Exception as err:
            raise IngestError(
                "unreadable_pdf",
                f"PDF is password protected or encrypted: {err}",
            ) from err

    if len(reader.pages) == 0:
        raise IngestError("empty_file", "PDF contains no pages.")

    all_chunks: list[CodeChunk] = []
    has_any_text = False

    for page_idx, page in enumerate(reader.pages, start=1):
        try:
            page_text = page.extract_text() or ""
        except Exception as err:
            raise IngestError(
                "unreadable_pdf",
                f"Failed to extract text from page {page_idx}: {err}",
            ) from err

        page_text = page_text.strip()
        if not page_text:
            continue

        has_any_text = True
        page_path = f"{filename} (Page {page_idx})"
        page_chunks = chunk_text(page_path, page_text, prefer_boundaries=False)
        all_chunks.extend(page_chunks)

    if not has_any_text or not all_chunks:
        raise IngestError(
            "empty_file",
            "PDF contains no extractable text (e.g. scanned images without OCR).",
        )

    return all_chunks


def collect_repo_chunks(root_dir: str) -> list[CodeChunk]:
    """Traverse unpacked repository and extract chunks from valid UTF-8 source files."""
    all_chunks: list[CodeChunk] = []
    ignore_set = IGNORED_DIRECTORIES

    for dirpath, dirnames, filenames in os.walk(root_dir):
        # Filter directories in place to prevent descending into ignored folders
        dirnames[:] = [d for d in dirnames if d not in ignore_set]

        relevant_files = []
        for filename in filenames:
            full_path = os.path.join(dirpath, filename)
            rel_path = os.path.relpath(full_path, root_dir)

            # Quick pre-filter using ignored path check
            if is_ignored_path(rel_path):
                continue

            # Size check
            try:
                if os.path.getsize(full_path) > MAX_SINGLE_FILE_BYTES:
                    continue
            except OSError:
                continue

            relevant_files.append(full_path)

        # Process files in parallel
        with concurrent.futures.ThreadPoolExecutor() as executor:
            results = executor.map(
                lambda fp: _process_file(fp, root_dir), relevant_files
            )

        for result in results:
            if result is not None:
                rel_path, file_chunks = result
                all_chunks.extend(file_chunks)

    return all_chunks


def _token_counts(client: voyageai.Client, texts: list[str]) -> list[int]:
    """Exact token counts via the model tokenizer (local, no API call)."""
    try:
        tokenized = client.tokenize(texts, model=VOYAGE_MODEL)
        return [len(t) for t in tokenized]
    except Exception:  # noqa: BLE001
        # Fallback: conservative upper estimate (~2 chars/token for code).
        return [max(1, len(t) // 2) for t in texts]


def _split_into_token_aware_batches(
    texts: list[str],
    token_counts: list[int],
    max_tokens: int = SAFE_EMBEDDING_TOKENS,
) -> list[list[str]]:
    """Split texts into batches respecting the max tokens per batch limit."""
    if len(texts) != len(token_counts):
        raise ValueError("token_counts must align one-to-one with texts")

    batches: list[list[str]] = []
    current_batch: list[str] = []
    current_tokens = 0

    for text, count in zip(texts, token_counts):
        if count > max_tokens:
            # Single text exceeds limit - flush pending batch, then emit alone
            # (it will likely fail at the API on its own).
            if current_batch:
                batches.append(current_batch)
                current_batch = []
                current_tokens = 0
            batches.append([text])
            continue

        if current_batch and current_tokens + count > max_tokens:
            batches.append(current_batch)
            current_batch = [text]
            current_tokens = count
        else:
            current_batch.append(text)
            current_tokens += count

    if current_batch:
        batches.append(current_batch)

    return batches


def generate_embeddings(
    chunks: list[CodeChunk], api_key: str | None = None
) -> list[list[float]]:
    """Generate 1024-dimension embeddings for chunks using Voyage AI voyage-code-3."""
    key = api_key or os.getenv("VOYAGE_API_KEY")
    if not key:
        raise IngestError(
            "embed_failed", "VOYAGE_API_KEY environment variable is not set."
        )

    client = voyageai.Client(api_key=key)
    all_embeddings: list[list[float]] = []

    texts = [c.text for c in chunks]

    # Count tokens exactly, then pack batches under the safe 110k cap (120k is
    # the hard API limit; the headroom absorbs tokenizer/truncation differences).
    tokenize_started_at = time.monotonic()
    emit_progress_event("voyage_tokenize", "started", chunk_count=len(texts))
    token_counts = _token_counts(client, texts)
    emit_progress_event(
        "voyage_tokenize",
        "completed",
        elapsed_ms=_elapsed_ms(tokenize_started_at),
        chunk_count=len(texts),
        token_count=sum(token_counts),
    )
    batches = _split_into_token_aware_batches(
        texts, token_counts, SAFE_EMBEDDING_TOKENS
    )

    for batch_index, batch in enumerate(batches, start=1):
        batch_started_at = time.monotonic()
        batch_metrics = {
            "batch_index": batch_index,
            "batch_count": len(batches),
            "chunk_count": len(batch),
        }
        emit_progress_event("voyage_embed_batch", "started", **batch_metrics)
        try:
            result = client.embed(
                batch,
                model=VOYAGE_MODEL,
                input_type="document",
                output_dimension=1024,
            )
            all_embeddings.extend(result.embeddings)
        except Exception as err:
            raise IngestError(
                "embed_failed", f"Voyage AI embedding generation failed: {err}"
            ) from err
        emit_progress_event(
            "voyage_embed_batch",
            "completed",
            elapsed_ms=_elapsed_ms(batch_started_at),
            **batch_metrics,
        )

    return all_embeddings


def get_db_connection():
    """Get direct Postgres connection with pgvector registered."""
    db_url = os.getenv("DATABASE_URL_DIRECT") or os.getenv("DATABASE_URL")
    if not db_url:
        raise IngestError(
            "database_error",
            "DATABASE_URL_DIRECT or DATABASE_URL is not configured.",
        )
    hostname = urlparse(db_url).hostname or ""
    connection_options = (
        {"prepare_threshold": None} if "pooler" in hostname.lower() else {}
    )
    conn = psycopg.connect(db_url, **connection_options)
    register_vector(conn)
    return conn


def process_ingest_job(job_id: str) -> dict[str, Any]:
    """Execute complete ingest pipeline for a job ID."""
    database_connect_started_at = time.monotonic()
    emit_progress_event("database_connect", "started")
    conn = get_db_connection()
    emit_progress_event(
        "database_connect",
        "completed",
        elapsed_ms=_elapsed_ms(database_connect_started_at),
        database_url_direct_configured=int(
            bool(os.getenv("DATABASE_URL_DIRECT"))
        ),
    )
    temp_dir = tempfile.mkdtemp(prefix="repomind_ingest_")

    try:
        mark_running_started_at = time.monotonic()
        emit_progress_event("mark_running", "started")
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, kind, repo_url, status FROM ingest_jobs WHERE id = %s",
                (job_id,),
            )
            row = cur.fetchone()
            if not row:
                raise IngestError(
                    "job_not_found", f"Job ID {job_id} not found in database."
                )

            _, kind, repo_url, _ = row
            if kind == "upload":
                conn.close()
                return process_upload_job(job_id)

            # Mark job running
            cur.execute(
                """
                UPDATE ingest_jobs
                SET status = 'running', started_at = NOW(), error = NULL
                WHERE id = %s
                """,
                (job_id,),
            )
            conn.commit()
        emit_progress_event(
            "mark_running",
            "completed",
            elapsed_ms=_elapsed_ms(mark_running_started_at),
        )

        # Step 1: Validate URL
        owner, repo, identity = parse_and_validate_github_url(repo_url)
        origin_url = f"https://github.com/{owner}/{repo}"

        # Step 2: Resolve snapshot and download tarball
        default_branch, commit_sha = resolve_repo_snapshot(owner, repo)
        download_ref = commit_sha or default_branch or "HEAD"
        tarball_path = os.path.join(temp_dir, "repo.tar.gz")
        extract_dir = os.path.join(temp_dir, "extracted")
        os.makedirs(extract_dir, exist_ok=True)

        github_download_started_at = time.monotonic()
        emit_progress_event("github_download", "started")
        download_tarball(owner, repo, tarball_path, ref=download_ref)
        emit_progress_event(
            "github_download",
            "completed",
            elapsed_ms=_elapsed_ms(github_download_started_at),
            archive_bytes=os.path.getsize(tarball_path),
        )

        # Step 3: Unpack and check size
        archive_unpack_started_at = time.monotonic()
        emit_progress_event("archive_unpack", "started")
        root_content_dir = unpack_and_verify_size(tarball_path, extract_dir)
        emit_progress_event(
            "archive_unpack",
            "completed",
            elapsed_ms=_elapsed_ms(archive_unpack_started_at),
            archive_bytes=os.path.getsize(tarball_path),
        )

        # Step 4: Collect chunks
        file_chunking_started_at = time.monotonic()
        emit_progress_event("file_chunking", "started")
        chunks = collect_repo_chunks(root_content_dir)
        emit_progress_event(
            "file_chunking",
            "completed",
            elapsed_ms=_elapsed_ms(file_chunking_started_at),
            chunk_count=len(chunks),
        )
        if not chunks:
            raise IngestError(
                "empty_repo",
                "No indexable source code files found in repository.",
            )

        # Step 5: Embed chunks
        embeddings = generate_embeddings(chunks)

        # Step 6: Write to Postgres
        postgres_write_started_at = time.monotonic()
        emit_progress_event("postgres_write", "started", chunk_count=len(chunks))
        with conn.cursor() as cur:
            # Upsert source
            cur.execute(
                """
                INSERT INTO sources (
                    id, kind, identity, origin_url, default_branch, commit_sha,
                    indexed_at, created_at, updated_at
                )
                VALUES (gen_random_uuid(), 'github_repo', %s, %s, %s, %s, NOW(), NOW(), NOW())
                ON CONFLICT (kind, identity) DO UPDATE
                SET updated_at = NOW(), origin_url = %s,
                    default_branch = %s, commit_sha = %s, indexed_at = NOW()
                RETURNING id
                """,
                (
                    identity,
                    origin_url,
                    default_branch,
                    commit_sha,
                    origin_url,
                    default_branch,
                    commit_sha,
                ),
            )
            source_row = cur.fetchone()
            source_id = source_row[0]

            # Link source to job
            cur.execute(
                "UPDATE ingest_jobs SET source_id = %s WHERE id = %s",
                (source_id, job_id),
            )

            # Ensure chat session exists for source
            cur.execute(
                """
                INSERT INTO chats (id, source_id, created_at, updated_at)
                VALUES (gen_random_uuid(), %s, NOW(), NOW())
                ON CONFLICT (source_id) DO NOTHING
                """,
                (source_id,),
            )

            # Delete old chunks for this source
            cur.execute("DELETE FROM chunks WHERE source_id = %s", (source_id,))

            # Batch insert new chunks
            chunk_records = []
            for chunk, emb in zip(chunks, embeddings):
                chunk_records.append(
                    (
                        source_id,
                        job_id,
                        chunk.path,
                        chunk.start_line,
                        chunk.end_line,
                        chunk.anchor_label,
                        chunk.anchor_line,
                        chunk.text,
                        emb,
                    )
                )

            cur.executemany(
                """
                INSERT INTO chunks (
                    id, source_id, job_id, path, start_line, end_line,
                    anchor_label, anchor_line, text, embedding
                )
                VALUES (gen_random_uuid(), %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                chunk_records,
            )

            # Mark job succeeded
            cur.execute(
                """
                UPDATE ingest_jobs
                SET status = 'succeeded', finished_at = NOW(), error = NULL
                WHERE id = %s
                """,
                (job_id,),
            )
            conn.commit()
        emit_progress_event(
            "postgres_write",
            "completed",
            elapsed_ms=_elapsed_ms(postgres_write_started_at),
            chunk_count=len(chunks),
        )

        return {
            "status": "succeeded",
            "jobId": job_id,
            "sourceId": str(source_id),
            "chunksCount": len(chunks),
        }

    except IngestError as err:
        conn.rollback()
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE ingest_jobs
                SET status = 'failed', finished_at = NOW(), error = %s
                WHERE id = %s
                """,
                (f"{err.code}: {err.message}", job_id),
            )
            # Remove any chunks inserted by this job
            cur.execute("DELETE FROM chunks WHERE job_id = %s", (job_id,))
            conn.commit()
        return {"status": "failed", "jobId": job_id, "error": str(err)}

    except Exception as err:  # noqa: BLE001
        conn.rollback()
        safe_msg = f"internal_error: Unexpected error during ingestion: {err}"
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE ingest_jobs
                SET status = 'failed', finished_at = NOW(), error = %s
                WHERE id = %s
                """,
                (safe_msg, job_id),
            )
            cur.execute("DELETE FROM chunks WHERE job_id = %s", (job_id,))
            conn.commit()
        return {"status": "failed", "jobId": job_id, "error": safe_msg}

    finally:
        conn.close()
        shutil.rmtree(temp_dir, ignore_errors=True)


def process_upload_job(job_id: str) -> dict[str, Any]:
    """Execute complete ingest pipeline for an uploaded document job ID."""
    conn = get_db_connection()

    try:
        with conn.cursor() as cur:
            cur.execute(
                "SELECT id, source_id, status FROM ingest_jobs WHERE id = %s",
                (job_id,),
            )
            row = cur.fetchone()
            if not row:
                raise IngestError(
                    "job_not_found", f"Job ID {job_id} not found in database."
                )

            _, source_id, _ = row
            if not source_id:
                raise IngestError(
                    "job_not_found", f"Upload job {job_id} is missing source_id."
                )

            # Mark job running
            cur.execute(
                """
                UPDATE ingest_jobs
                SET status = 'running', started_at = NOW(), error = NULL
                WHERE id = %s
                """,
                (job_id,),
            )
            conn.commit()

            # Fetch source_files
            cur.execute(
                """
                SELECT filename, mime_type, byte_size, raw_text, file_data
                FROM source_files
                WHERE source_id = %s
                """,
                (source_id,),
            )
            file_row = cur.fetchone()
            if not file_row:
                raise IngestError(
                    "file_not_found",
                    f"No uploaded file found for source {source_id}.",
                )

            filename, mime_type, byte_size, raw_text, file_data = file_row

        if byte_size > MAX_UPLOAD_BYTES:
            raise IngestError(
                "too_large",
                "Uploaded file exceeds 10 MB size limit.",
            )

        # Chunk document
        is_pdf = filename.lower().endswith(".pdf") or mime_type == "application/pdf"
        if is_pdf:
            if file_data is None:
                raise IngestError("empty_file", "PDF file data is empty.")
            pdf_bytes = bytes(file_data)
            chunks = extract_pdf_chunks(filename, pdf_bytes)
        else:
            text_content = raw_text
            if text_content is None and file_data is not None:
                try:
                    text_content = bytes(file_data).decode("utf-8")
                except UnicodeDecodeError as err:
                    raise IngestError(
                        "bad_file_type",
                        "File content is not valid UTF-8 text.",
                    ) from err

            if not text_content or not text_content.strip():
                raise IngestError("empty_file", "Uploaded file contains no text.")

            chunks = chunk_text(filename, text_content, prefer_boundaries=False)

        if not chunks:
            raise IngestError(
                "empty_file",
                "No indexable content found in uploaded document.",
            )

        # Generate embeddings
        embeddings = generate_embeddings(chunks)

        # Write to Postgres
        with conn.cursor() as cur:
            # Update source timestamp
            cur.execute(
                "UPDATE sources SET updated_at = NOW() WHERE id = %s",
                (source_id,),
            )

            # Ensure chat exists
            cur.execute(
                """
                INSERT INTO chats (id, source_id, created_at, updated_at)
                VALUES (gen_random_uuid(), %s, NOW(), NOW())
                ON CONFLICT (source_id) DO NOTHING
                """,
                (source_id,),
            )

            # Delete old chunks for this source
            cur.execute("DELETE FROM chunks WHERE source_id = %s", (source_id,))

            # Batch insert new chunks
            chunk_records = []
            for chunk, emb in zip(chunks, embeddings):
                chunk_records.append(
                    (
                        source_id,
                        job_id,
                        chunk.path,
                        chunk.start_line,
                        chunk.end_line,
                        chunk.text,
                        emb,
                    )
                )

            cur.executemany(
                """
                INSERT INTO chunks (id, source_id, job_id, path, start_line, end_line, text, embedding)
                VALUES (gen_random_uuid(), %s, %s, %s, %s, %s, %s, %s)
                """,
                chunk_records,
            )

            # Mark job succeeded
            cur.execute(
                """
                UPDATE ingest_jobs
                SET status = 'succeeded', finished_at = NOW(), error = NULL
                WHERE id = %s
                """,
                (job_id,),
            )
            conn.commit()

        return {
            "status": "succeeded",
            "jobId": job_id,
            "sourceId": str(source_id),
            "chunksCount": len(chunks),
        }

    except IngestError as err:
        conn.rollback()
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE ingest_jobs
                SET status = 'failed', finished_at = NOW(), error = %s
                WHERE id = %s
                """,
                (f"{err.code}: {err.message}", job_id),
            )
            cur.execute("DELETE FROM chunks WHERE job_id = %s", (job_id,))
            conn.commit()
        return {"status": "failed", "jobId": job_id, "error": str(err)}

    except Exception as err:  # noqa: BLE001
        conn.rollback()
        safe_msg = f"internal_error: Unexpected error during document ingestion: {err}"
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE ingest_jobs
                SET status = 'failed', finished_at = NOW(), error = %s
                WHERE id = %s
                """,
                (safe_msg, job_id),
            )
            cur.execute("DELETE FROM chunks WHERE job_id = %s", (job_id,))
            conn.commit()
        return {"status": "failed", "jobId": job_id, "error": safe_msg}

    finally:
        conn.close()
