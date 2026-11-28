export const MAX_IMAGES: number;
export const MAX_IMAGE_BYTES: number;
export const MAX_COMMAND_BYTES: number;
export const MAX_PENDING_INPUT_BYTES: number;
export const MAX_IMAGE_EDGE: number;
export const imageMimeTypes: readonly string[];
export interface ImageAttachment { mimeType: "image/png" | "image/jpeg"; data: string; name?: string | undefined }
export function binaryBytes(binary: string): Uint8Array<ArrayBuffer>;
export function imageInfo(bytes: Uint8Array): { mimeType: string; width: number; height: number } | undefined;
export function imageInputError(images: unknown): string | undefined;
export function imageIdentity(images: readonly ImageAttachment[] | undefined): unknown[] | undefined;
