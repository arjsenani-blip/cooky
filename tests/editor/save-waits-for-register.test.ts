// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { ElectronHost } from '../../src/editor/host/electron-host.js';

describe('ElectronHost.saveExisting', () => {
  it('waits for an in-flight path registration before writing', async () => {
    const order: string[] = [];
    let finishRegister!: () => void;
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      openPathRegister: () => new Promise((r) => { finishRegister = () => { order.push('registered'); r(null); }; }),
      saveExisting: async () => { order.push('saved'); },
    };
    const host = new ElectronHost();
    const reg = host.openPathRegister('/tmp/a.docx');
    const save = host.saveExisting('/tmp/a.docx', new Uint8Array());
    await Promise.resolve();
    expect(order).toEqual([]);
    finishRegister();
    await Promise.all([reg, save]);
    expect(order).toEqual(['registered', 'saved']);
  });
});
