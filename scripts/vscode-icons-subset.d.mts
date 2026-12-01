import type { Plugin } from "vite";

export function reachableIconNames(): Set<string>;
export function iconKey(svgName: string): string;
export function iconSubset(): { icons: Record<string, unknown>; width?: number; [key: string]: unknown };
export function vscodeIconsSubset(): Plugin;
