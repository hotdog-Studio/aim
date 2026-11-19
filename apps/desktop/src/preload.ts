// The window's preload script (design 6.4, 6.5): it exposes `window.aimDesktop` to the page and nothing else. One of the two files that load
// Electron (src/imports.test.ts). It holds no decision: `installBridge` (bridge.ts) is the logic and is tested; this file only hands it the
// three Electron objects it needs. It runs in the sandbox, so it is built as one file with no other import than `electron`.
import { contextBridge, ipcRenderer } from 'electron';
import { installBridge } from './bridge.ts';

installBridge(process.argv, (channel, ...args) => ipcRenderer.invoke(channel, ...args), (name, api) => contextBridge.exposeInMainWorld(name, api));
