#!/usr/bin/env node
import { ConfigError, loadConfig } from './config.js';
import { run } from './run.js';

async function main(): Promise<void> {
  await run(loadConfig());
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`woodpecker-mcp: ${error.message}`);
    process.exit(2);
  }
  console.error(error);
  process.exit(1);
});
