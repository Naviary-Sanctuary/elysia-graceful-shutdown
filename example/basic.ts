import { Elysia } from 'elysia';
import { gracefulShutdown } from '../src';

const connections = new Set<string>();

const app = new Elysia()
  .use(
    gracefulShutdown({
      signals: ['SIGINT', 'SIGTERM'],
      preShutdown: ({ signal }) => {
        console.log(`shutdown started by ${signal ?? 'manual trigger'}`);
      },
      onShutdown: ({ reason }) => {
        console.log(`running cleanup for ${reason}`);
        connections.forEach((id) => {
          console.log(`closing connection: ${id}`);
        });
        connections.clear();
      },
      finally: ({ state, outcome }) => {
        console.log('shutdown finished', { state, outcome });
      },
    }),
  )
  .get('/', () => 'hello graceful shutdown')
  .get('/connect/:id', ({ params }) => {
    connections.add(params.id);

    return {
      connected: params.id,
      activeConnections: connections.size,
    };
  });

app.listen(3000, app.decorator.gracefulShutdown.assertAttached);

console.log('server listening on http://localhost:3000');
console.log('try GET /connect/demo and then press Ctrl+C');
