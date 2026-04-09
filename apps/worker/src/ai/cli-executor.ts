// Copyright (C) 2025 Keygraph, Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation.

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { PentestError } from '../services/error-handling.js';
import { ErrorCode } from '../types/errors.js';
import { matchesBillingTextPattern } from '../utils/billing-detection.js';
import type { ModelTier } from './models.js';

const CLAUDE_CLI = process.env.CLAUDE_CLI_PATH || 'claude';

export interface CliExecutorOptions {
  model: string;
  maxTurns: number;
  cwd: string;
  env: Record<string, string>;
  modelTier: ModelTier;
}

export interface CliMessageLoopResult {
  turnCount: number;
  result: string | null;
  apiErrorDetected: boolean;
  cost: number;
  model?: string | undefined;
  structuredOutput?: unknown;
}

export type MessageCallback = (message: Record<string, unknown>) => Promise<void>;

export async function executeViaCli(
  prompt: string,
  options: CliExecutorOptions,
  onMessage?: MessageCallback,
): Promise<CliMessageLoopResult> {
  const args = buildCliArgs(options);

  const childEnv: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...options.env,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };

  for (const key of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) {
    delete childEnv[key];
  }

  const child = spawn(CLAUDE_CLI, args, {
    cwd: options.cwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let spawnError: Error | null = null;
  child.on('error', (err) => {
    spawnError = err;
  });

  const writeOk = child.stdin.write(prompt);
  if (!writeOk) {
    await new Promise<void>((resolve) => child.stdin.once('drain', resolve));
  }
  child.stdin.end();

  let turnCount = 0;
  let result: string | null = null;
  let apiErrorDetected = false;
  let cost = 0;
  let model: string | undefined;
  let structuredOutput: unknown;
  let stderrChunks = '';

  child.stderr.on('data', (chunk: Buffer) => {
    stderrChunks += chunk.toString();
  });
  child.stderr.on('error', () => {});

  const rl = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
  rl.on('error', () => {});

  for await (const line of rl) {
    if (!line.trim()) continue;

    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (onMessage) {
      await onMessage(message);
    }

    const type = message.type as string | undefined;

    if (type === 'assistant') {
      turnCount++;
    }

    if (type === 'result') {
      result = (message.result as string) ?? null;
      cost = (message.total_cost_usd as number) ?? 0;
      model = message.model as string | undefined;

      if (message.is_error === true) {
        apiErrorDetected = true;
      }

      if (result && matchesBillingTextPattern(result)) {
        apiErrorDetected = true;
      }

      if (message.structured_output !== undefined) {
        structuredOutput = message.structured_output;
      }
    }
  }

  rl.close();

  const exitCode = await new Promise<number>((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode);
    } else {
      child.on('close', (code) => resolve(code ?? 1));
    }
  });

  if (spawnError) {
    const err = spawnError as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') {
      throw new PentestError(
        `Claude CLI not found at '${CLAUDE_CLI}'. Install it or set CLAUDE_CLI_PATH.`,
        'config',
        false,
        { exitCode: -1 },
        ErrorCode.AUTH_FAILED,
      );
    }
    throw new PentestError(`Failed to spawn Claude CLI: ${err.message}`, 'network', true, { exitCode: -1 });
  }

  if (exitCode !== 0 && !result) {
    const errorMsg = stderrChunks.trim() || `Claude CLI exited with code ${exitCode}`;
    throw classifyCliError(errorMsg, exitCode);
  }

  return {
    turnCount,
    result,
    apiErrorDetected,
    cost,
    model,
    ...(structuredOutput !== undefined && { structuredOutput }),
  };
}

function buildCliArgs(options: CliExecutorOptions): string[] {
  return [
    '--model',
    options.model,
    '--max-turns',
    String(options.maxTurns),
    '--verbose',
    '--output-format',
    'stream-json',
    '--dangerously-skip-permissions',
    '-p',
  ];
}

function classifyCliError(errorMsg: string, exitCode: number): PentestError {
  const lower = errorMsg.toLowerCase();

  if (lower.includes('spending cap') || lower.includes('rate limit') || lower.includes('usage limit')) {
    return new PentestError(
      `Claude CLI billing limit: ${errorMsg.slice(0, 200)}`,
      'billing',
      true,
      { exitCode },
      ErrorCode.SPENDING_CAP_REACHED,
    );
  }

  if (lower.includes('not logged in') || lower.includes('authentication') || lower.includes('unauthorized')) {
    return new PentestError(
      `Claude CLI auth error: ${errorMsg.slice(0, 200)}. Run 'claude login' to authenticate.`,
      'config',
      false,
      { exitCode },
      ErrorCode.AUTH_FAILED,
    );
  }

  if (lower.includes('network') || lower.includes('timeout') || lower.includes('econnrefused')) {
    return new PentestError(`Claude CLI network error: ${errorMsg.slice(0, 200)}`, 'network', true, { exitCode });
  }

  return new PentestError(`Claude CLI failed (exit ${exitCode}): ${errorMsg.slice(0, 200)}`, 'network', true, {
    exitCode,
  });
}
