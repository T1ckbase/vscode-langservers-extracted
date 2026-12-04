import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import {
  ConfigurationRequest,
  createProtocolConnection,
  DefinitionRequest,
  DidChangeConfigurationNotification,
  DidOpenTextDocumentNotification,
  DocumentDiagnosticRequest,
  DocumentLinkRequest,
  ExitNotification,
  HoverRequest,
  InitializedNotification,
  InitializeRequest,
  Location,
  ShutdownRequest,
  type InitializeParams,
  type ProtocolConnection,
} from 'vscode-languageserver-protocol/node';

import packageJson from './package.json' with { type: 'json' };

class LspClient implements AsyncDisposable {
  child: ChildProcess;
  conn: ProtocolConnection;
  private exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private stderr = '';

  constructor(child: ChildProcess, conn: ProtocolConnection) {
    this.child = child;
    this.conn = conn;
    child.stderr?.on('data', (chunk: Buffer | string) => {
      this.stderr += chunk.toString();
    });
    this.exited =
      child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve({ code: child.exitCode, signal: child.signalCode })
        : new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  }

  private withStderr(message: string): string {
    const trimmed = this.stderr.trim();
    return trimmed ? `${message}\nServer stderr:\n${trimmed}` : message;
  }

  static async start(
    binPath: string,
    initOptions: Partial<InitializeParams> = {},
    setup?: (conn: ProtocolConnection) => void,
  ) {
    const child = spawn('node', [binPath, '--stdio']);
    const conn = createProtocolConnection(child.stdout!, child.stdin!);
    const client = new LspClient(child, conn);
    setup?.(conn);
    conn.listen();

    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      await Promise.race([
        (async () => {
          await conn.sendRequest(InitializeRequest.type, {
            processId: process.pid,
            rootUri: null,
            capabilities: {},
            clientInfo: { name: 'test' },
            ...initOptions,
          });
          await conn.sendNotification(InitializedNotification.type, {});
        })(),
        new Promise<never>((_, reject) => {
          child.once('error', reject);
          timer = setTimeout(() => reject(new Error(client.withStderr('Server initialization timed out'))), 4000);
          timer.unref();
        }),
      ]);
      return client;
    } catch (error) {
      await client[Symbol.asyncDispose]().catch(() => {});
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async [Symbol.asyncDispose]() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { code, signal } = await Promise.race([
        (async () => {
          if (this.child.exitCode === null && this.child.signalCode === null) {
            try {
              await this.conn.sendRequest(ShutdownRequest.type);
              await this.conn.sendNotification(ExitNotification.type);
            } catch {
              // Ignore connection broken errors if process terminated early
            }
          }
          return await this.exited;
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(this.withStderr('Server process failed to exit within 3s'))), 3000);
          timer.unref();
        }),
      ]);
      if (signal !== null) {
        throw new Error(this.withStderr(`Server process terminated by signal ${signal}`));
      }
      if (code !== 0) {
        throw new Error(this.withStderr(`Server process exited with code ${code}`));
      }
    } finally {
      clearTimeout(timer);
      this.child.kill();
      this.conn.dispose();
    }
  }
}

test('vscode-css-language-server', async () => {
  await using client = await LspClient.start(
    packageJson.bin['vscode-css-language-server'],
    {
      capabilities: {
        workspace: { configuration: true },
        textDocument: { diagnostic: { dynamicRegistration: true } },
      },
    },
    (conn) => {
      conn.onRequest(ConfigurationRequest.type, (params) => params.items.map(() => null));
    },
  );

  const uri = 'file:///test.css';
  await client.conn.sendNotification(DidOpenTextDocumentNotification.type, {
    textDocument: {
      uri,
      languageId: 'css',
      version: 1,
      text: 'button { text-box: normal; invalid-css-property: 0; }\n',
    },
  });

  const hover = await client.conn.sendRequest(HoverRequest.type, {
    textDocument: { uri },
    position: { line: 0, character: 16 },
  });

  assert.match(JSON.stringify(hover), /MDN Reference/);

  const result = await client.conn.sendRequest(DocumentDiagnosticRequest.type, {
    textDocument: { uri },
  });

  assert.equal(result.kind, 'full');
  if (result.kind === 'full') {
    assert.ok(result.items.length > 0);
    assert.ok(typeof result.items[0]!.message === 'string');
    assert.match(result.items[0]!.message, /Unknown property/);
  }
});

test('vscode-html-language-server', async () => {
  await using client = await LspClient.start(
    packageJson.bin['vscode-html-language-server'],
    {
      capabilities: {
        workspace: { configuration: true },
        textDocument: { diagnostic: { dynamicRegistration: true } },
      },
    },
    (conn) => {
      conn.onRequest(ConfigurationRequest.type, (params) =>
        params.items.map((item) => (item.section === 'js/ts' ? {} : null)),
      );
    },
  );

  const uri = 'file:///test.html';
  await client.conn.sendNotification(DidOpenTextDocumentNotification.type, {
    textDocument: {
      uri,
      languageId: 'html',
      version: 1,
      text: '<script>Uint8Array.fromBase64</script>\n<style>p { invalid-css-property: 0; }</style>\n',
    },
  });

  const hover = await client.conn.sendRequest(HoverRequest.type, {
    textDocument: { uri },
    position: { line: 0, character: 24 },
  });

  assert.ok(JSON.stringify(hover).includes('Creates a new `Uint8Array` from a base64-encoded string.'));

  const definition = await client.conn.sendRequest(DefinitionRequest.type, {
    textDocument: { uri },
    position: { line: 0, character: 24 },
  });

  assert.ok(Array.isArray(definition));
  const loc = definition[0];
  assert.ok(Location.is(loc));
  assert.ok(loc.uri.startsWith('file:///'));
  assert.ok(loc.uri.includes('typescript/lib/lib.esnext'));

  const result = await client.conn.sendRequest(DocumentDiagnosticRequest.type, {
    textDocument: { uri },
  });

  assert.equal(result.kind, 'full');
  if (result.kind === 'full') {
    assert.ok(result.items.length > 0);
    assert.ok(typeof result.items[0]!.message === 'string');
    assert.match(result.items[0]!.message, /Unknown property/);
  }
});

test('vscode-json-language-server', async () => {
  await using client = await LspClient.start(packageJson.bin['vscode-json-language-server'], {
    capabilities: {
      textDocument: { hover: { contentFormat: ['markdown', 'plaintext'] } },
    },
  });

  await client.conn.sendNotification(DidChangeConfigurationNotification.type, {
    settings: {
      json: {
        schemas: [
          {
            fileMatch: ['*test.json'],
            uri: 'custom://schema.json',
            schema: {
              properties: {
                foo: { description: 'Description of foo property' },
              },
            },
          },
        ],
      },
    },
  });

  const uri = 'file:///test.json';
  await client.conn.sendNotification(DidOpenTextDocumentNotification.type, {
    textDocument: {
      uri,
      languageId: 'json',
      version: 1,
      text: '{\n  "foo": 123\n}\n',
    },
  });

  const hover = await client.conn.sendRequest(HoverRequest.type, {
    textDocument: { uri },
    position: { line: 1, character: 4 },
  });

  assert.match(JSON.stringify(hover), /Description of foo property/);
});

test('vscode-markdown-language-server', async () => {
  await using client = await LspClient.start(packageJson.bin['vscode-markdown-language-server'], {}, (conn) => {
    conn.onRequest('markdown/parse', () => []);
  });

  const uri = 'file:///test.md';
  await client.conn.sendNotification(DidOpenTextDocumentNotification.type, {
    textDocument: {
      uri,
      languageId: 'markdown',
      version: 1,
      text: '[Neovim](https://neovim.io)\n',
    },
  });

  const links = await client.conn.sendRequest(DocumentLinkRequest.type, {
    textDocument: { uri },
  });

  assert.ok(links);
  assert.equal(links.length, 1);
  assert.equal(links[0]!.target, 'https://neovim.io/');
});

test('vscode-eslint-language-server', { timeout: 10000 }, async () => {
  await using client = await LspClient.start(
    packageJson.bin['vscode-eslint-language-server'],
    {
      capabilities: {
        workspace: { configuration: true },
        textDocument: { diagnostic: { dynamicRegistration: true } },
      },
    },
    (conn) => {
      conn.onRequest(ConfigurationRequest.type, (params) =>
        params.items.map(() => ({
          validate: 'on',
          options: {
            overrideConfigFile: true,
            overrideConfig: [{ rules: { 'no-unused-vars': 'error' } }],
          },
        })),
      );
    },
  );

  const uri = pathToFileURL(join(process.cwd(), 'test.js')).href;
  await client.conn.sendNotification(DidOpenTextDocumentNotification.type, {
    textDocument: {
      uri,
      languageId: 'javascript',
      version: 1,
      text: 'const x = 1;\n',
    },
  });

  const result = await client.conn.sendRequest(DocumentDiagnosticRequest.type, {
    textDocument: { uri },
  });

  assert.equal(result.kind, 'full');
  if (result.kind === 'full') {
    assert.equal(result.items.length, 1);
    assert.equal(result.items[0]!.code, 'no-unused-vars');
    assert.ok(typeof result.items[0]!.message === 'string');
    assert.match(result.items[0]!.message, /assigned a value but never used/);
  }
});
