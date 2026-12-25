// SPDX-License-Identifier: AGPL-3.0-only
// What an open message offers itself (P22.04): the message knows it (MessageReader.tsx), the menu that shows it is in the
// bar over the reader, or in the head of the message when no bar takes it.

export type ReaderPanel = 'none' | 'headers' | 'source';
export type MessageTool = 'unsubscribe' | 'headers' | 'source';

export interface MessageTools {
  readonly messageId: string;
  /** One-click unsubscribe is offered (never for suspected spam, reader/unsubscribe.ts). */
  readonly unsubscribe: boolean;
  /** What is open over the text. */
  readonly panel: ReaderPanel;
  run(tool: MessageTool): void;
}
