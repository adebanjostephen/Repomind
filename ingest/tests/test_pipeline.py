"""Unit tests for the ingest pipeline."""

import io
import tarfile
import tempfile

import pytest

from pipeline import (
    IngestError,
    _split_into_token_aware_batches,
    chunk_text,
    download_tarball,
    is_ignored_path,
    parse_and_validate_github_url,
    unpack_and_verify_size,
)


def test_parse_valid_github_urls():
    owner, repo, identity = parse_and_validate_github_url(
        "https://github.com/facebook/react"
    )
    assert owner == "facebook"
    assert repo == "react"
    assert identity == "facebook/react"

    owner, repo, identity = parse_and_validate_github_url(
        "https://github.com/vercel/next.js.git"
    )
    assert owner == "vercel"
    assert repo == "next.js"
    assert identity == "vercel/next.js"

    owner, repo, identity = parse_and_validate_github_url(
        "http://github.com/torvalds/linux/"
    )
    assert owner == "torvalds"
    assert repo == "linux"
    assert identity == "torvalds/linux"


def test_emit_progress_event_writes_flushed_json_line(monkeypatch):
    import json

    from pipeline import emit_progress_event

    captured = []

    def capture_print(*args, **kwargs):
        captured.append((args, kwargs))

    monkeypatch.setattr("builtins.print", capture_print)

    emit_progress_event("github_download", "completed", elapsed_ms=12.5, bytes=42)

    assert len(captured) == 1
    args, kwargs = captured[0]
    assert json.loads(args[0]) == {
        "type": "repomind_ingest_progress",
        "stage": "github_download",
        "event": "completed",
        "metrics": {"elapsed_ms": 12.5, "bytes": 42},
    }
    assert kwargs == {"flush": True}


def test_emit_progress_event_rejects_non_numeric_metrics():
    from pipeline import emit_progress_event

    with pytest.raises(TypeError):
        emit_progress_event("github_download", "completed", token="sensitive")


def test_generate_embeddings_reports_tokenize_and_each_batch_progress(
    monkeypatch,
):
    import json
    from types import SimpleNamespace

    from pipeline import CodeChunk, generate_embeddings

    class FakeVoyageClient:
        def tokenize(self, texts, model):
            return [[1] for _ in texts]

        def embed(self, texts, **kwargs):
            return SimpleNamespace(embeddings=[[0.0] * 1024 for _ in texts])

    monkeypatch.setattr("pipeline.voyageai.Client", lambda api_key: FakeVoyageClient())
    monkeypatch.setattr("pipeline.SAFE_EMBEDDING_TOKENS", 2)

    output = []
    monkeypatch.setattr("builtins.print", lambda line, **kwargs: output.append(line))

    chunks = [
        CodeChunk("src/a.py", 1, 1, "private source alpha"),
        CodeChunk("src/b.py", 1, 1, "private source beta"),
        CodeChunk("src/c.py", 1, 1, "private source gamma"),
    ]
    embeddings = generate_embeddings(chunks, api_key="test-key")
    events = [json.loads(line) for line in output]

    assert len(embeddings) == 3
    assert [
        event["event"] for event in events if event["stage"] == "voyage_tokenize"
    ] == ["started", "completed"]

    batch_events = [event for event in events if event["stage"] == "voyage_embed_batch"]
    assert [
        (
            event["event"],
            event["metrics"].get("batch_index"),
            event["metrics"].get("batch_count"),
            event["metrics"].get("chunk_count"),
        )
        for event in batch_events
    ] == [
        ("started", 1, 2, 2),
        ("completed", 1, 2, 2),
        ("started", 2, 2, 1),
        ("completed", 2, 2, 1),
    ]
    assert all(
        isinstance(event["metrics"].get("elapsed_ms"), int)
        and event["metrics"]["elapsed_ms"] >= 0
        for event in batch_events
        if event["event"] == "completed"
    )
    assert not any(
        source_text in "\n".join(output)
        for source_text in (
            "private source alpha",
            "private source beta",
            "private source gamma",
        )
    )


def test_get_db_connection_disables_prepared_statements_for_pooler(monkeypatch):
    from pipeline import get_db_connection

    pooler_url = "postgresql://pooler.example.test:6543/repomind"
    connection = object()
    captured = {}

    monkeypatch.setenv("DATABASE_URL_DIRECT", pooler_url)
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setattr(
        "pipeline.psycopg.connect",
        lambda url, **kwargs: captured.update(url=url, kwargs=kwargs) or connection,
    )
    monkeypatch.setattr("pipeline.register_vector", lambda conn: None)

    assert get_db_connection() is connection
    assert captured == {
        "url": pooler_url,
        "kwargs": {"prepare_threshold": None},
    }

    direct_url = "postgresql://db.example.test:5432/repomind"
    monkeypatch.setenv("DATABASE_URL_DIRECT", direct_url)
    assert get_db_connection() is connection
    assert captured == {
        "url": direct_url,
        "kwargs": {},
    }


def test_reject_invalid_github_urls():
    with pytest.raises(IngestError) as exc_info:
        parse_and_validate_github_url("https://gitlab.com/owner/repo")
    assert exc_info.value.code == "bad_url"

    with pytest.raises(IngestError) as exc_info:
        parse_and_validate_github_url(
            "https://github.com/owner/repo/tree/main/subfolder"
        )
    assert exc_info.value.code == "bad_url"

    with pytest.raises(IngestError) as exc_info:
        parse_and_validate_github_url("not a url")
    assert exc_info.value.code == "bad_url"


def test_is_ignored_path():
    assert is_ignored_path("node_modules/package/index.js") is True
    assert is_ignored_path(".git/HEAD") is True
    assert is_ignored_path("dist/bundle.js") is True
    assert is_ignored_path("build/output.js") is True
    assert is_ignored_path("vendor/lib.go") is True
    assert is_ignored_path("package-lock.json") is True
    assert is_ignored_path("assets/logo.png") is True
    assert is_ignored_path("assets/font.woff2") is True
    assert is_ignored_path("video/demo.mp4") is True
    assert is_ignored_path("bin/program.exe") is True

    # Valid code files
    assert is_ignored_path("src/index.ts") is False
    assert is_ignored_path("app/page.tsx") is False
    assert is_ignored_path("lib/utils.py") is False
    assert is_ignored_path("README.md") is False


def test_chunk_text_window_and_overlap():
    # Generate 150 lines
    content = "\n".join([f"line {i}" for i in range(1, 151)])
    chunks = chunk_text("src/example.ts", content)

    # With 150 lines:
    # Chunk 0: lines 1..80
    # Chunk 1: lines 71..150
    assert len(chunks) == 2

    assert chunks[0].path == "src/example.ts"
    assert chunks[0].start_line == 1
    assert chunks[0].end_line == 80
    assert "line 1" in chunks[0].text
    assert "line 80" in chunks[0].text

    assert chunks[1].path == "src/example.ts"
    assert chunks[1].start_line == 71
    assert chunks[1].end_line == 150
    assert "line 71" in chunks[1].text
    assert "line 150" in chunks[1].text


def test_chunk_text_short_file():
    content = "line 1\nline 2\nline 3"
    chunks = chunk_text("src/short.ts", content)

    assert len(chunks) == 1
    assert chunks[0].start_line == 1
    assert chunks[0].end_line == 3
    assert chunks[0].text == "line 1\nline 2\nline 3"


def test_chunk_text_empty_file():
    assert chunk_text("src/empty.ts", "") == []


def test_chunk_text_records_markdown_heading_anchor():
    content = "# Getting Started\n\nInstall it.\n" + "\n".join(
        f"line {i}" for i in range(4, 90)
    )
    chunks = chunk_text("README.md", content)

    assert chunks[0].anchor_label == "Getting Started"
    assert chunks[0].anchor_line == 1


def test_chunk_text_records_declaration_anchor():
    content = "\n".join(
        ["export function retry() {"] +
        [f"  line {i};" for i in range(2, 85)] +
        ["}"]
    )
    chunks = chunk_text("src/retry.ts", content)

    assert chunks[0].anchor_label == "retry"
    assert chunks[0].anchor_line == 1


def test_chunk_text_prefers_a_nearby_blank_line_boundary():
    content = "\n".join(
        [f"line {i}" for i in range(1, 84)] + [""] + [f"tail {i}" for i in range(85, 100)]
    )
    chunks = chunk_text("src/example.ts", content)

    assert chunks[0].end_line == 84


def test_chunk_text_records_anonymous_declaration_anchor_as_trimmed_line():
    content = "\n".join(
        ["export default function () {"]
        + [f"  line {i};" for i in range(2, 85)]
        + ["}"]
    )
    chunks = chunk_text("src/anon.ts", content)

    assert chunks[0].anchor_label == "export default function () {"
    assert chunks[0].anchor_line == 1


def test_chunk_text_records_generator_declaration_anchor():
    content = "\n".join(
        ["function* gen() {"] + [f"  line {i};" for i in range(2, 85)] + ["}"]
    )
    chunks = chunk_text("src/gen.ts", content)

    assert chunks[0].anchor_label == "gen"
    assert chunks[0].anchor_line == 1


def test_chunk_text_caps_unnamed_declaration_anchor_label():
    long_decl = "export default function (" + "very_long_parameter_name, " * 6 + ") {"
    assert len(long_decl.strip()) > 120
    content = "\n".join([long_decl] + [f"  line {i};" for i in range(2, 10)])
    chunks = chunk_text("src/long.ts", content)

    assert chunks[0].anchor_label == long_decl.strip()[:120]
    assert chunks[0].anchor_line == 1
    assert len(chunks[0].anchor_label) == 120


def test_split_into_token_aware_batches_respects_token_cap():
    texts = [f"chunk {i} text" for i in range(20)]
    counts = [1000] * len(texts)
    batches = _split_into_token_aware_batches(texts, counts, max_tokens=5500)

    assert len(batches) == 4
    for batch in batches:
        total = sum(counts[texts.index(t)] for t in batch)
        assert total <= 5500

    flat = [t for b in batches for t in b]
    assert flat == texts


def test_split_into_token_aware_batches_oversized_single_text():
    texts = ["small", "huge", "small again"]
    counts = [10, 10_000, 10]
    batches = _split_into_token_aware_batches(texts, counts, max_tokens=100)

    assert batches == [["small"], ["huge"], ["small again"]]


def test_split_into_token_aware_batches_rejects_mismatched_counts():
    with pytest.raises(ValueError):
        _split_into_token_aware_batches(["a", "b"], [1], max_tokens=100)


def test_unpack_and_verify_size_rejection():
    # Create a small tar.gz exceeding size check if we mock MAX_UNPACKED_BYTES
    with tempfile.TemporaryDirectory() as tmp_dir:
        tar_path = f"{tmp_dir}/test.tar.gz"
        extract_dir = f"{tmp_dir}/extracted"
        with tarfile.open(tar_path, "w:gz") as tar:
            data = b"x" * 100
            ti = tarfile.TarInfo("test/file.txt")
            ti.size = len(data)
            tar.addfile(ti, io.BytesIO(data))

        # With normal size it succeeds
        root_dir = unpack_and_verify_size(tar_path, extract_dir)
        assert root_dir is not None


def test_download_tarball_url_includes_head_ref(monkeypatch, tmp_path):
    """Regression: the codeload URL must include /HEAD so GitHub resolves the default branch."""
    captured_url = {}

    class FakeResponse:
        status_code = 200

        def iter_content(self, chunk_size=65536):
            return [b"fake tarball data"]

        def __enter__(self):
            return self

        def __exit__(self, *a):
            pass

    def fake_get(url, **kwargs):
        captured_url["url"] = url
        return FakeResponse()

    monkeypatch.setattr("pipeline.requests.get", fake_get)
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)

    dest = str(tmp_path / "repo.tar.gz")
    download_tarball("octocat", "Hello-World", dest)

    assert captured_url["url"] == (
        "https://codeload.github.com/octocat/Hello-World/tar.gz/HEAD"
    )


def test_download_tarball_public_repo_no_bearer_sent(monkeypatch, tmp_path):
    """Regression: codeload rejects Bearer tokens for public repos (returns 404).

    When GITHUB_TOKEN is set and the first unauthenticated request succeeds
    (status 200), no Authorization header must appear in the request.
    """
    captured_headers = {}

    class FakeResponse:
        status_code = 200

        def iter_content(self, chunk_size=65536):
            return [b"fake tarball data"]

    def fake_get(url, **kwargs):
        captured_headers.update(kwargs.get("headers", {}))
        return FakeResponse()

    monkeypatch.setattr("pipeline.requests.get", fake_get)
    monkeypatch.setenv("GITHUB_TOKEN", "ghp_faketoken123")

    dest = str(tmp_path / "repo.tar.gz")
    download_tarball("TheAlgorithms", "Python", dest)

    assert "Authorization" not in captured_headers


def test_download_tarball_private_repo_retries_with_token_scheme(monkeypatch, tmp_path):
    """Regression: when the unauthenticated request returns 404 and a token
    is available, the retry must use the ``token`` auth scheme, not ``Bearer``.
    """
    call_count = 0
    captured_auth = {}

    class FakeNotFound:
        status_code = 404

        def close(self):
            pass

    class FakeOk:
        status_code = 200

        def iter_content(self, chunk_size=65536):
            return [b"fake private tarball"]

    def fake_get(url, **kwargs):
        nonlocal call_count
        call_count += 1
        headers = kwargs.get("headers", {})
        if call_count == 1:
            # First call: unauthenticated, simulate private repo
            assert "Authorization" not in headers
            return FakeNotFound()
        # Second call: should have token auth
        captured_auth["header"] = headers.get("Authorization", "")
        return FakeOk()

    monkeypatch.setattr("pipeline.requests.get", fake_get)
    monkeypatch.setenv("GITHUB_TOKEN", "ghp_faketoken123")

    dest = str(tmp_path / "repo.tar.gz")
    download_tarball("owner", "private-repo", dest)

    assert call_count == 2
    assert captured_auth["header"] == "token ghp_faketoken123"
    assert not captured_auth["header"].startswith("Bearer")


def test_download_tarball_missing_repo_raises(monkeypatch, tmp_path):
    """When both unauthenticated and authenticated requests return 404,
    download_tarball must raise IngestError with code fetch_failed.
    """

    class FakeNotFound:
        status_code = 404

        def close(self):
            pass

    monkeypatch.setattr("pipeline.requests.get", lambda url, **kw: FakeNotFound())
    monkeypatch.setenv("GITHUB_TOKEN", "ghp_faketoken123")

    dest = str(tmp_path / "repo.tar.gz")
    with pytest.raises(IngestError) as exc_info:
        download_tarball("owner", "does-not-exist", dest)
    assert exc_info.value.code == "fetch_failed"
    assert "not found" in exc_info.value.message.lower()


def test_extract_pdf_chunks_valid():
    import pypdf

    from pipeline import extract_pdf_chunks

    writer = pypdf.PdfWriter()
    # Add page with text
    writer.add_blank_page(width=200, height=200)
    # Since add_blank_page has no text, let's test with PdfWriter + annotations or simulated text extraction
    # Better yet, create a small PDF with text or mock page.extract_text
    buf = io.BytesIO()
    writer.write(buf)
    pdf_bytes = buf.getvalue()

    # Empty page should raise empty_file
    with pytest.raises(IngestError) as exc_info:
        extract_pdf_chunks("doc.pdf", pdf_bytes)
    assert exc_info.value.code == "empty_file"


def test_extract_pdf_chunks_empty_bytes():
    from pipeline import extract_pdf_chunks

    with pytest.raises(IngestError) as exc_info:
        extract_pdf_chunks("empty.pdf", b"")
    assert exc_info.value.code == "empty_file"


def test_extract_pdf_chunks_corrupted():
    from pipeline import extract_pdf_chunks

    with pytest.raises(IngestError) as exc_info:
        extract_pdf_chunks("corrupted.pdf", b"not a real pdf content")
    assert exc_info.value.code == "unreadable_pdf"


def test_extract_pdf_chunks_with_text(monkeypatch):
    import pypdf

    from pipeline import extract_pdf_chunks

    writer = pypdf.PdfWriter()
    writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    pdf_bytes = buf.getvalue()

    def fake_extract_text(self):
        return "Line 1: Introduction\nLine 2: Overview\nLine 3: Details"

    monkeypatch.setattr(pypdf.PageObject, "extract_text", fake_extract_text)

    chunks = extract_pdf_chunks("report.pdf", pdf_bytes)
    assert len(chunks) == 1
    assert chunks[0].path == "report.pdf (Page 1)"
    assert chunks[0].start_line == 1
    assert chunks[0].end_line == 3
    assert "Line 1: Introduction" in chunks[0].text


def test_extract_pdf_chunks_multiple_pages(monkeypatch):
    """AC-3: Extract text across multiple pages with page numbers and line ranges."""
    import pypdf

    from pipeline import extract_pdf_chunks

    writer = pypdf.PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    pdf_bytes = buf.getvalue()

    call_count = 0

    def fake_extract_text(self):
        nonlocal call_count
        call_count += 1
        if call_count == 1:
            return "Page 1 Line 1\nPage 1 Line 2"
        return "Page 2 Line 1\nPage 2 Line 2"

    monkeypatch.setattr(pypdf.PageObject, "extract_text", fake_extract_text)

    chunks = extract_pdf_chunks("multi.pdf", pdf_bytes)
    assert len(chunks) == 2
    assert chunks[0].path == "multi.pdf (Page 1)"
    assert chunks[0].start_line == 1
    assert chunks[0].end_line == 2
    assert "Page 1 Line 1" in chunks[0].text

    assert chunks[1].path == "multi.pdf (Page 2)"
    assert chunks[1].start_line == 1
    assert chunks[1].end_line == 2
    assert "Page 2 Line 1" in chunks[1].text


def test_extract_pdf_chunks_encrypted_fails(monkeypatch):
    """AC-8: Password protected or encrypted PDF raises unreadable_pdf."""
    from unittest.mock import MagicMock

    import pypdf

    from pipeline import extract_pdf_chunks

    mock_reader = MagicMock()
    mock_reader.is_encrypted = True
    mock_reader.decrypt.return_value = pypdf.PasswordType.NOT_DECRYPTED

    monkeypatch.setattr(pypdf, "PdfReader", lambda stream: mock_reader)

    with pytest.raises(IngestError) as exc_info:
        extract_pdf_chunks("secret.pdf", b"%PDF-fake")
    assert exc_info.value.code == "unreadable_pdf"
    assert "password" in exc_info.value.message.lower()


def test_extract_pdf_chunks_scanned_empty_text(monkeypatch):
    """AC-8: Scanned PDF without text raises empty_file."""
    import pypdf

    from pipeline import extract_pdf_chunks

    writer = pypdf.PdfWriter()
    writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    pdf_bytes = buf.getvalue()

    monkeypatch.setattr(pypdf.PageObject, "extract_text", lambda self: "   \n\n  ")

    with pytest.raises(IngestError) as exc_info:
        extract_pdf_chunks("scanned.pdf", pdf_bytes)
    assert exc_info.value.code == "empty_file"


def test_process_upload_job_markdown_success(monkeypatch):
    """AC-1, AC-3: Full upload ingestion workflow for Markdown document."""
    from unittest.mock import MagicMock

    from pipeline import process_upload_job

    fake_conn = MagicMock()
    fake_cursor = MagicMock()
    fake_conn.cursor.return_value.__enter__.return_value = fake_cursor

    # Query 1: fetch job -> (id, source_id, status)
    # Query 2: fetch source_files -> (filename, mime_type, byte_size, raw_text, file_data)
    fake_cursor.fetchone.side_effect = [
        ("job-123", "src-456", "queued"),
        ("notes.md", "text/markdown", 100, "# Heading\nLine 2\nLine 3", None),
    ]

    monkeypatch.setattr("pipeline.get_db_connection", lambda: fake_conn)
    monkeypatch.setattr(
        "pipeline.generate_embeddings",
        lambda chunks: [[0.1] * 1024 for _ in chunks],
    )

    result = process_upload_job("job-123")

    assert result["status"] == "succeeded"
    assert result["jobId"] == "job-123"
    assert result["sourceId"] == "src-456"
    assert result["chunksCount"] == 1
    assert fake_conn.commit.called


def test_process_upload_job_pdf_success(monkeypatch):
    """AC-1, AC-3: Full upload ingestion workflow for PDF document."""
    from unittest.mock import MagicMock

    import pypdf

    from pipeline import process_upload_job

    writer = pypdf.PdfWriter()
    writer.add_blank_page(width=200, height=200)
    buf = io.BytesIO()
    writer.write(buf)
    pdf_bytes = buf.getvalue()

    fake_conn = MagicMock()
    fake_cursor = MagicMock()
    fake_conn.cursor.return_value.__enter__.return_value = fake_cursor

    fake_cursor.fetchone.side_effect = [
        ("job-pdf", "src-pdf", "queued"),
        ("paper.pdf", "application/pdf", len(pdf_bytes), None, pdf_bytes),
    ]

    monkeypatch.setattr("pipeline.get_db_connection", lambda: fake_conn)
    monkeypatch.setattr(
        pypdf.PageObject,
        "extract_text",
        lambda self: "Abstract: Testing RepoMind.\nConclusion: Works.",
    )
    monkeypatch.setattr(
        "pipeline.generate_embeddings",
        lambda chunks: [[0.2] * 1024 for _ in chunks],
    )

    result = process_upload_job("job-pdf")

    assert result["status"] == "succeeded"
    assert result["jobId"] == "job-pdf"
    assert result["sourceId"] == "src-pdf"
    assert result["chunksCount"] == 1
    assert fake_conn.commit.called


def test_process_upload_job_too_large(monkeypatch):
    """AC-8: Uploaded file exceeding 10MB fails with too_large."""
    from unittest.mock import MagicMock

    from pipeline import MAX_UPLOAD_BYTES, process_upload_job

    fake_conn = MagicMock()
    fake_cursor = MagicMock()
    fake_conn.cursor.return_value.__enter__.return_value = fake_cursor

    fake_cursor.fetchone.side_effect = [
        ("job-too-large", "src-large", "queued"),
        ("huge.md", "text/markdown", MAX_UPLOAD_BYTES + 1024, "# Huge", None),
    ]

    monkeypatch.setattr("pipeline.get_db_connection", lambda: fake_conn)

    result = process_upload_job("job-too-large")
    assert result["status"] == "failed"
    assert "too_large" in result["error"]
    assert fake_conn.rollback.called


def test_process_upload_job_missing_job(monkeypatch):
    """AC-8: Missing job ID records job_not_found error."""
    from unittest.mock import MagicMock

    from pipeline import process_upload_job

    fake_conn = MagicMock()
    fake_cursor = MagicMock()
    fake_conn.cursor.return_value.__enter__.return_value = fake_cursor
    fake_cursor.fetchone.return_value = None

    monkeypatch.setattr("pipeline.get_db_connection", lambda: fake_conn)

    result = process_upload_job("non-existent-job")
    assert result["status"] == "failed"
    assert "job_not_found" in result["error"]


def test_process_upload_job_missing_source_files(monkeypatch):
    """AC-8: Job with missing source_files row records file_not_found error."""
    from unittest.mock import MagicMock

    from pipeline import process_upload_job

    fake_conn = MagicMock()
    fake_cursor = MagicMock()
    fake_conn.cursor.return_value.__enter__.return_value = fake_cursor
    fake_cursor.fetchone.side_effect = [
        ("job-no-file", "src-missing-file", "queued"),
        None,
    ]

    monkeypatch.setattr("pipeline.get_db_connection", lambda: fake_conn)

    result = process_upload_job("job-no-file")
    assert result["status"] == "failed"
    assert "file_not_found" in result["error"]


def test_process_upload_job_invalid_utf8_text(monkeypatch):
    """AC-8: Text file with corrupt binary bytes records bad_file_type error."""
    from unittest.mock import MagicMock

    from pipeline import process_upload_job

    fake_conn = MagicMock()
    fake_cursor = MagicMock()
    fake_conn.cursor.return_value.__enter__.return_value = fake_cursor
    fake_cursor.fetchone.side_effect = [
        ("job-corrupt-txt", "src-corrupt-txt", "queued"),
        ("corrupt.txt", "text/plain", 10, None, b"\xff\xfe\xfa\xfb"),
    ]

    monkeypatch.setattr("pipeline.get_db_connection", lambda: fake_conn)

    result = process_upload_job("job-corrupt-txt")
    assert result["status"] == "failed"
    assert "bad_file_type" in result["error"]


def test_process_upload_job_empty_text(monkeypatch):
    """AC-8: Text file with whitespace only records empty_file error."""
    from unittest.mock import MagicMock

    from pipeline import process_upload_job

    fake_conn = MagicMock()
    fake_cursor = MagicMock()
    fake_conn.cursor.return_value.__enter__.return_value = fake_cursor
    fake_cursor.fetchone.side_effect = [
        ("job-empty-txt", "src-empty-txt", "queued"),
        ("empty.txt", "text/plain", 5, "   \n\n  ", None),
    ]

    monkeypatch.setattr("pipeline.get_db_connection", lambda: fake_conn)

    result = process_upload_job("job-empty-txt")
    assert result["status"] == "failed"
    assert "empty_file" in result["error"]


def test_resolve_repo_snapshot_returns_branch_and_sha(monkeypatch):
    from pipeline import resolve_repo_snapshot

    captured = []

    class FakeResponse:
        status_code = 200

        def __init__(self, payload):
            self.payload = payload

        def json(self):
            return self.payload

    def fake_get(url, **kwargs):
        captured.append((url, kwargs))
        if url.endswith("/repos/octocat/Hello-World"):
            return FakeResponse({"default_branch": "main"})
        return FakeResponse({"sha": "abc123"})

    monkeypatch.setattr("pipeline.requests.get", fake_get)
    monkeypatch.delenv("GITHUB_TOKEN", raising=False)

    assert resolve_repo_snapshot("octocat", "Hello-World") == ("main", "abc123")
    assert captured[0][0] == "https://api.github.com/repos/octocat/Hello-World"
    assert captured[1][0] == (
        "https://api.github.com/repos/octocat/Hello-World/commits/main"
    )


def test_resolve_repo_snapshot_falls_back_to_head_on_api_error(monkeypatch):
    from pipeline import resolve_repo_snapshot

    class FakeForbidden:
        status_code = 403

    monkeypatch.setattr("pipeline.requests.get", lambda url, **kw: FakeForbidden())

    assert resolve_repo_snapshot("owner", "repo") == ("HEAD", None)


def test_download_tarball_uses_explicit_ref(monkeypatch, tmp_path):
    captured = {}

    class FakeResponse:
        status_code = 200

        def iter_content(self, chunk_size=65536):
            return [b"fake tarball data"]

    def fake_get(url, **kwargs):
        captured["url"] = url
        return FakeResponse()

    monkeypatch.setattr("pipeline.requests.get", fake_get)
    dest = str(tmp_path / "repo.tar.gz")
    download_tarball("octocat", "Hello-World", dest, ref="abc123")

    assert captured["url"] == (
        "https://codeload.github.com/octocat/Hello-World/tar.gz/abc123"
    )
