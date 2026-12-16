import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { ProcessManager } from '../../process/ProcessManager.js';
import { MemoryStorage } from '../../storage/MemoryStorage.js';
import { fileWriteTool } from '../../tools/file-tools.js';
import type { ToolContext } from '../../tools/Tool.js';
import { WorkspaceProviderUnavailableError, WorkspaceConflictError } from '../errors.js';
import { WorkspaceDefinitionStore } from '../WorkspaceDefinitionStore.js';
import { WorkspaceInstanceStore } from '../WorkspaceInstanceStore.js';
import { WorkspaceRegistry } from '../WorkspaceRegistry.js';
import { loadExternalWorkspaceProvider } from './loadExternalWorkspaceProvider.js';

it('handles errors from an installed provider with a private copy of core', async () => {
  const root = await mkdtemp(join(tmpdir(), 'legion-isolated-'));
  const storage = new MemoryStorage();
  const processManager = new ProcessManager({ storage, workspaceRoot: root });
  const instances = new WorkspaceInstanceStore(storage);
  const registry = new WorkspaceRegistry({
    collectiveRoot: root,
    definitions: new WorkspaceDefinitionStore(root),
    instances,
    providers: new Map(),
  });
  try {
    const pkg = join(root, 'node_modules', 'isolated-provider');
    const sdk = join(pkg, 'node_modules', '@legion-collective', 'core');
    await mkdir(sdk, { recursive: true });
    // Compile just the actual SDK error module so the test needs neither dist nor a network install.
    const source = await readFile(new URL('../errors.ts', import.meta.url), 'utf8');
    await writeFile(
      join(sdk, 'package.json'),
      JSON.stringify({ name: '@legion-collective/core', type: 'module', exports: './errors.js' }),
    );
    await writeFile(
      join(sdk, 'errors.js'),
      ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }),
    );
    await writeFile(
      join(pkg, 'package.json'),
      JSON.stringify({ name: 'isolated-provider', type: 'module', exports: './index.js' }),
    );
    await writeFile(
      join(pkg, 'index.js'),
      `
 import {WorkspaceConflictError,WorkspaceProviderUnavailableError,WorkspaceProviderReconcileError} from '@legion-collective/core';
 export function createProvider({name,kind,collectiveRoot}) {
   return { name,kind, capabilities:{static:false,create:false,destroy:false,start:true,stop:false,fs:true,exec:false,interactive:false,tty:false},
     async start(){},
     async open({id}){
       if(id==='offline')throw new WorkspaceProviderUnavailableError('daemon offline');
       if(id==='paused')throw new WorkspaceProviderReconcileError('error','paused container');
       return {instanceId:id,rootPath:collectiveRoot,fs:{async conditionalWrite(){throw new WorkspaceConflictError('stale file')}}};
     }
   };
 }`,
    );
    const provider = await loadExternalWorkspaceProvider(
      { name: 'isolated', kind: 'fixture', module: 'isolated-provider' },
      { collectiveRoot: root, processManager },
    );
    registry.registerProvider(provider);
    for (const id of ['offline', 'paused', 'files'])
      await instances.save({
        id,
        provider: 'isolated',
        definitionId: 'team',
        creatorId: 'alice',
        state: 'running',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    await expect(provider.open((await instances.get('offline'))!)).rejects.not.toBeInstanceOf(
      WorkspaceProviderUnavailableError,
    );
    await registry.load();
    expect(await instances.get('offline')).toMatchObject({
      state: 'error',
      error: 'daemon offline',
    });
    expect(await instances.get('paused')).toMatchObject({
      state: 'error',
      error: 'paused container',
    });
    const workspace = await provider.open((await instances.get('files'))!);
    await expect(workspace.fs.conditionalWrite!('file', 'new', 'old')).rejects.not.toBeInstanceOf(
      WorkspaceConflictError,
    );
    await expect(
      fileWriteTool.execute(
        { path: 'file', mode: 'conditional', revision: 'old', content: 'new' },
        { workspace } as ToolContext,
      ),
    ).resolves.toMatchObject({ status: 'error', error: 'stale file', data: { code: 'conflict' } });
  } finally {
    await registry.close();
    await processManager.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});
