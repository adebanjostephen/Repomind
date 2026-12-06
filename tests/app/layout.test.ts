import { Children, isValidElement } from "react";
import type { ElementType, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/font/google", () => ({
  Geist_Mono: () => ({ variable: "--font-geist-mono" }),
  Plus_Jakarta_Sans: () => ({ variable: "--font-plus-jakarta" }),
}));

import { Analytics } from "@vercel/analytics/next";
import RootLayout from "@/app/layout";

function containsComponent(node: ReactNode, target: ElementType): boolean {
  return Children.toArray(node).some((child) => {
    if (!isValidElement<{ children?: ReactNode }>(child)) return false;
    return (
      child.type === target ||
      containsComponent(child.props.children, target)
    );
  });
}

describe("RootLayout", () => {
  it("renders Vercel Analytics", () => {
    const layout = RootLayout({
      params: Promise.resolve({}),
      children: "App content",
    });

    expect(containsComponent(layout, Analytics)).toBe(true);
  });
});
