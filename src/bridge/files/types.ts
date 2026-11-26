export type OutgoingFile = {
  name: string;
  data: Buffer;
  caption?: string;
  sessionId: string;
};

export type SentFile = { fileId?: string; messageId?: string };

/** A definite platform rejection; other upload errors may have an unknown outcome. */
export class FileSendRejected extends Error {}

export class FileDeliveryError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

export type FileDeliveryInput = { path: string; caption?: string; requestId: string };
export type FileDeliveryResult = SentFile & {
  status: "sent" | "failed" | "unknown";
  platform: "telegram" | "slack";
  error?: string;
};

export type FileDeliveryContext = {
  instruction: string;
  bind: (turnId: string) => void;
  revoke: () => void;
};
