import * as vscode from 'vscode';

const SECRET_PATTERNS: RegExp[] = [
  /(sk-[a-zA-Z0-9_-]{6})[a-zA-Z0-9_-]+/g,
  /(Bearer\s+[a-zA-Z0-9._-]{6})[a-zA-Z0-9._-]+/gi,
  /("x-api-key"\s*:\s*")[^"]+(")/gi,
  /("authorization"\s*:\s*")[^"]+(")/gi,
];

export function sanitizeLogText(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (...args) => {
      if (args.length >= 4 && typeof args[2] === 'string' && args[2] === '"') {
        return `${args[1]}***REDACTED***${args[2]}`;
      }
      return `${args[1]}***REDACTED***`;
    });
  }
  return out;
}

export class Logger implements vscode.Disposable {
  private readonly channel: vscode.OutputChannel;

  constructor(name = 'VeloCode') {
    this.channel = vscode.window.createOutputChannel(name);
  }

  private isDebugEnabled(): boolean {
    return vscode.workspace.getConfiguration('velocode').get<boolean>('enableDebugLogs', false);
  }

  info(message: string): void {
    this.channel.appendLine(`[INFO ${new Date().toISOString()}] ${sanitizeLogText(message)}`);
  }

  warn(message: string): void {
    this.channel.appendLine(`[WARN ${new Date().toISOString()}] ${sanitizeLogText(message)}`);
  }

  error(message: string, err?: unknown): void {
    const detail = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : err ? String(err) : '';
    this.channel.appendLine(
      `[ERROR ${new Date().toISOString()}] ${sanitizeLogText(message)}${detail ? `\n${sanitizeLogText(detail)}` : ''}`,
    );
  }

  debug(message: string): void {
    if (!this.isDebugEnabled()) {
      return;
    }
    this.channel.appendLine(`[DEBUG ${new Date().toISOString()}] ${sanitizeLogText(message)}`);
  }

  show(): void {
    this.channel.show(true);
  }

  dispose(): void {
    this.channel.dispose();
  }
}
