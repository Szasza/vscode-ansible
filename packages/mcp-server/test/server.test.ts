import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const PACKAGES = path.resolve(process.cwd(), fs.existsSync('packages') ? 'packages' : '..');

const DUMP = JSON.stringify({
    all: {
        module: {
            'ansible.builtin.copy': {
                doc: { collection: 'ansible.builtin', short_description: 'Copy files' },
            },
        },
    },
});

// Stands in for ansible-doc: runs until the `release` file exists, then prints the dump
const FAKE_ANSIBLE_DOC = `#!${process.execPath}
const fs = require('fs');
fs.writeFileSync('started', '');
const timer = setInterval(() => {
    if (!fs.existsSync('release')) return;
    clearInterval(timer);
    process.stderr.write('[WARNING]: noise\\n');
    process.stdout.write(${JSON.stringify(DUMP)}, () => fs.writeFileSync('finished', ''));
}, 20);
`;

interface Response {
    id: number;
    result: { tools?: { name: string }[]; content?: { text: string }[] };
}

// The fake tool is a script with a shebang, which Windows cannot execute
describe.skipIf(process.platform === 'win32')('MCP server process', () => {
    let bundleDir: string;
    let workDir: string;
    let server: ChildProcessWithoutNullStreams;
    let exitCode: number | null | undefined;
    let responses: Response[];

    beforeAll(() => {
        bundleDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ansible-mcp-bundle-'));
        buildSync({
            entryPoints: [path.join(PACKAGES, 'mcp-server/src/server.ts')],
            outfile: path.join(bundleDir, 'server.js'),
            bundle: true,
            platform: 'node',
            alias: {
                '@ansible/developer-services': path.join(PACKAGES, 'services/src'),
                '@ansible/common': path.join(PACKAGES, 'common/src'),
            },
            logLevel: 'error',
        });
    });

    afterAll(() => {
        fs.rmSync(bundleDir, { recursive: true, force: true });
    });

    beforeEach(async () => {
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ansible-mcp-server-'));
        fs.writeFileSync(path.join(workDir, 'ansible-doc'), FAKE_ANSIBLE_DOC, { mode: 0o755 });
        exitCode = undefined;
        responses = [];

        server = spawn(process.execPath, [path.join(bundleDir, 'server.js')], {
            cwd: workDir,
            env: { PATH: `${workDir}:/usr/bin:/bin`, HOME: workDir },
        });
        server.on('exit', (code) => (exitCode = code));
        let buffer = '';
        server.stdout.on('data', (chunk: Buffer) => {
            const lines = (buffer + chunk.toString()).split('\n');
            buffer = lines.pop() ?? '';
            responses.push(...lines.map((line) => JSON.parse(line) as Response));
        });
        server.stderr.resume();

        send(1, 'initialize', {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
        });
        await response(1);
        await waitForFile('started');
    });

    afterEach(async () => {
        release();
        server.kill('SIGKILL');
        await vi.waitUntil(() => server.exitCode !== null || server.signalCode !== null);
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    /**
     * Sends a JSON-RPC request to the server.
     * @param id - Request ID used to match the response.
     * @param method - MCP method name.
     * @param params - Method parameters.
     */
    function send(id: number, method: string, params: Record<string, unknown> = {}): void {
        server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    }

    /**
     * Waits for the response to a request.
     * @param id - ID of the request.
     * @returns The parsed response.
     */
    function response(id: number): Promise<Response> {
        return vi.waitFor(
            () => {
                const found = responses.find((r) => r.id === id);
                if (!found) {
                    throw new Error(`No response to request ${String(id)}`);
                }
                return found;
            },
            { timeout: 4000 },
        );
    }

    /**
     * Waits until a file exists in the working directory.
     * @param name - File name.
     */
    async function waitForFile(name: string): Promise<void> {
        await vi.waitUntil(() => fs.existsSync(path.join(workDir, name)), { timeout: 4000 });
    }

    /** Lets the fake ansible-doc finish. */
    function release(): void {
        fs.writeFileSync(path.join(workDir, 'release'), '');
    }

    it('connects and lists tools while the index is still being built', async () => {
        send(2, 'tools/list');
        const { result } = await response(2);

        expect(result.tools?.map((t) => t.name)).toContain('search_ansible_plugins');
        expect(fs.existsSync(path.join(workDir, 'finished'))).toBe(false);
    });

    it('answers a search made during indexing once the index is ready', async () => {
        send(2, 'tools/call', { name: 'search_ansible_plugins', arguments: { query: 'copy' } });
        release();

        expect((await response(2)).result.content?.[0].text).toContain('ansible.builtin.copy');
    });

    it.each([
        ['SIGTERM', () => server.kill('SIGTERM')],
        ['SIGINT', () => server.kill('SIGINT')],
        [
            'a client disconnect',
            () => {
                server.stdin.end();
                server.stdout.destroy();
                server.stderr.destroy();
            },
        ],
        [
            'a disconnect followed by SIGTERM',
            () => {
                server.stdin.end();
                server.kill('SIGTERM');
            },
        ],
    ])('finishes and caches the index after %s', async (_name, stop) => {
        stop();
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(exitCode).toBeUndefined();

        release();
        await vi.waitUntil(() => exitCode !== undefined, { timeout: 4000 });

        expect(exitCode).toBe(0);
        expect(fs.existsSync(path.join(workDir, 'finished'))).toBe(true);
        const cache = JSON.parse(
            fs.readFileSync(
                path.join(workDir, '.cache/ansible-environments/collections-metadata.json'),
                'utf8',
            ),
        ) as { collections: { name: string }[] };
        expect(cache.collections.map((c) => c.name)).toEqual(['ansible.builtin']);
    });
});
