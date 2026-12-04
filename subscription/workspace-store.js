import { privateStore } from './private-store.js';
import { sandboxStore } from './sandbox-store.js';

export const usingSandboxStorage = process.env.PRINTLAB_STORAGE_BACKEND === 'sandbox';
export const legacyVersionStore = usingSandboxStorage && process.env.BLOB_READ_WRITE_TOKEN ? privateStore : null;
export const workspaceStore = usingSandboxStorage ? sandboxStore : process.env.BLOB_READ_WRITE_TOKEN ? privateStore : null;
