// Test-only worker that fails while loading: the pool must report a startup failure, not respawn forever.
throw new Error('fixture startup failure');
