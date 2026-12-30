import { Docker, exec, type Request } from './docker.js';

const docker = new Docker(process.argv[2], { context: process.argv[3] });
const creating = new Set<Promise<void>>();

process.once('disconnect', async () => {
  await Promise.allSettled(creating);
  try {
    await docker.cleanup();
  } catch (error) {
    process.exitCode = 1;
    console.error(error instanceof Error ? error.message : String(error));
  }
});

process.on('message', ({ id, args, options }: Request) => {
  const reply = (value: object) => {
    if (process.connected) process.send?.({ id, ...value }, () => {});
  };
  const task = exec('docker', args, options).then(
    (result) => reply({ result }),
    (error) => reply({ error: String(error) }),
  );
  creating.add(task);
  void task.finally(() => creating.delete(task));
});
