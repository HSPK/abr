export const MAX_IMAGES: number;
export const MAX_IMAGE_BYTES: number;
export const MAX_COMMAND_BYTES: number;
export const MAX_PENDING_INPUT_BYTES: number;
export const MAX_IMAGE_EDGE: number;
export const imageMimeTypes: readonly string[];
export interface ImageAttachment { mimeType: "image/png" | "image/jpeg"; data: string; name?: string | undefined }
export function binaryBytes(binary: string): Uint8Array<ArrayBuffer>;
export function imageInfo(bytes: Uint8Array): { mimeType: string; width: number; height: number } | undefined;
export function imageCountLimit(adapter?: string): number;
export function imageInputError(images: unknown, adapter?: string): string | undefined;
export function imagePayloadError(images: unknown): string | undefined;
export function fitsImageCommand(command: { attachments?: readonly ImageAttachment[] | undefined }): boolean;
export function imageIdentity(images: readonly ImageAttachment[] | undefined): unknown[] | undefined;
