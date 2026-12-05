// The window's preload script (design 6.4, 6.5): it exposes `window.aimDesktop` to the page and nothing else. One of the two files that load
// Electron (src/imports.test.ts). It holds no decision: `installBridge` (bridge.ts) is the logic and is tested; this file only hands it the
// three Electron objects it needs. It runs in the sandbox, so it is built as one file with no other import than `electron`.
import { contextBridge, ipcRenderer } from 'electron';
import { installBridge } from './bridge.ts';

// The preload runs in the page's own window, which has `location` (the shell's types have no DOM library). Its protocol says which page this is.
declare const location: { protocol: string };

installBridge(
  process.argv,
  location.protocol,
  (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  (name, api) => contextBridge.exposeInMainWorld(name, api),
  // The page gets the payload and never Electron's event; the answer stops this one listener.
  (channel, listener) => {
    const heard = (_event: unknown, payload: unknown): void => listener(payload);
    ipcRenderer.on(channel, heard);
    return () => {
      ipcRenderer.removeListener(channel, heard);
    };
  },
);
