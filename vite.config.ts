import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

/**
 * A browser cannot write the project folder, so while you are developing the dev server writes the
 * save for it: `save.json` in the repo, committed and pushed like any other file. That is what keeps
 * a run moving between machines — pull, start the game, the revision in the file is newer than this
 * browser's, so the file wins.
 *
 * Only the dev server has this. A built site has no writer and falls back to localStorage.
 */
const SAVE_FILE = resolve(process.cwd(), 'save.json');

function saveFileMirror(): Plugin {
  return {
    name: 'delver-save-mirror',
    configureServer(server) {
      // Writing the save must not look like a source change: no reload, no HMR.
      server.watcher.unwatch(SAVE_FILE);

      server.middlewares.use('/save.json', (_req, res) => {
        void readFile(SAVE_FILE, 'utf8')
          .then((text) => {
            res.setHeader('content-type', 'application/json');
            res.setHeader('cache-control', 'no-store');
            res.end(text);
          })
          .catch(() => {
            res.statusCode = 404;
            res.end('{}');
          });
      });

      server.middlewares.use('/api/save', (req, res) => {
        if (req.method !== 'POST') {
          res.statusCode = 405;
          res.end('POST only');
          return;
        }
        const chunks: Uint8Array[] = [];
        req.on('data', (chunk: Uint8Array) => chunks.push(chunk));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          // Never write a file the game would then refuse to load.
          try {
            const parsed = JSON.parse(body) as { version?: unknown; rev?: unknown };
            if (typeof parsed.version !== 'number' || typeof parsed.rev !== 'number') throw new Error('not a save');
          } catch {
            res.statusCode = 400;
            res.end('not a save');
            return;
          }
          void mkdir(dirname(SAVE_FILE), { recursive: true })
            .then(() => writeFile(SAVE_FILE, body, 'utf8'))
            .then(() => {
              res.statusCode = 204;
              res.end();
            })
            .catch(() => {
              res.statusCode = 500;
              res.end('cannot write save.json');
            });
        });
      });
    },
  };
}

export default defineConfig({ plugins: [saveFileMirror()] });
