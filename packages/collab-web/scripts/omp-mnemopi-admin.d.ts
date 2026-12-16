/**
 * Types for the memory admin entry (tsconfig `paths` maps `@oh-my-pi/pi-mnemopi/admin` here). This project
 * type-checks with the browser's DOM lib, and the real module graph (mnemopi -> pi-ai) only type-checks against
 * the workspace's non-DOM lib. bun still resolves the real module at runtime. Keep in sync with
 * packages/mnemopi/src/admin.ts.
 */

import type { MemoryAdmin, OpenMemoryAdminOptions } from "@oh-my-pi/pi-mnemopi/admin-types";

export type { MemoryAdmin, OpenMemoryAdminOptions };

export function openMemoryAdmin(options: OpenMemoryAdminOptions): MemoryAdmin;
