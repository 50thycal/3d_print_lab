import { privateStore } from './private-store.js';
import { sandboxStore } from './sandbox-store.js';

// A test deployment gets its own workers and its own saved work, so it can never disturb the live app.
export const isPreview = process.env.VERCEL_ENV === 'preview';
export const sandboxSuffix = isPreview ? '-preview' : '';
export const usingSandboxStorage = isPreview || process.env.PRINTLAB_STORAGE_BACKEND === 'sandbox';
export const legacyVersionStore = usingSandboxStorage && process.env.BLOB_READ_WRITE_TOKEN ? privateStore : null;
export const workspaceStore = usingSandboxStorage ? sandboxStore : process.env.BLOB_READ_WRITE_TOKEN ? privateStore : null;
