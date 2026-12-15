// Portions adapted from T3 Code (https://github.com/pingdotgg/t3code @ c267843e39, MIT License, Copyright (c) T3 Tools).
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

import type { ContentBlock, PromptCapabilities } from "@agentclientprotocol/sdk";

import {
  ANTIGRAVITY_AUDIO_MIME_TYPES,
  ANTIGRAVITY_IMAGE_MIME_TYPES,
  attachmentExtension,
  CODEX_AUDIO_EXTENSIONS,
  MAX_ANTIGRAVITY_TOTAL_ATTACHMENT_BYTES,
  MAX_NATIVE_AUDIO_BYTES,
  MAX_NATIVE_IMAGE_BYTES,
  normalizeMimeType,
  readBoundedFileBytes,
  resolveAudioMimeType,
  resolveImageMimeType,
  sniffImageMimeTypeFromBytes,
  validateCodexAudioFile,
} from "../../core/mediaAttachments.js";
import type { TurnAttachment } from "../../protocol/types.js";

export async function buildAcpPromptBlocks(
  text: string,
  attachments: ReadonlyArray<TurnAttachment> | undefined,
  promptCapabilities: PromptCapabilities | undefined,
): Promise<ContentBlock[]> {
  const blocks: ContentBlock[] = [{ type: "text", text }];
  if (!attachments || attachments.length === 0 || !promptCapabilities) {
    return blocks;
  }

  let totalBytes = 0;

  for (const attachment of attachments) {
    const localPath = attachment.path?.trim();
    if (!localPath) {
      continue;
    }

    const declaredImage = resolveImageMimeType(attachment, ANTIGRAVITY_IMAGE_MIME_TYPES);
    if (declaredImage !== null) {
      if (promptCapabilities.image !== true) {
        continue;
      }
      const maxBytes = Math.min(
        MAX_NATIVE_IMAGE_BYTES,
        MAX_ANTIGRAVITY_TOTAL_ATTACHMENT_BYTES - totalBytes,
      );
      const bytes = await readBoundedFileBytes(localPath, maxBytes);
      if (!bytes) {
        continue;
      }
      const sniffed = sniffImageMimeTypeFromBytes(bytes);
      if (!sniffed || !ANTIGRAVITY_IMAGE_MIME_TYPES.has(sniffed)) {
        continue;
      }
      totalBytes += bytes.length;
      blocks.push({
        type: "image",
        data: bytes.toString("base64"),
        mimeType: sniffed,
      });
      continue;
    }

    const declaredAudio = resolveAudioMimeType(attachment, ANTIGRAVITY_AUDIO_MIME_TYPES);
    if (declaredAudio !== null) {
      if (promptCapabilities.audio !== true) {
        continue;
      }
      const ext = attachmentExtension(attachment);
      if (CODEX_AUDIO_EXTENSIONS.has(ext)) {
        const validSize = await validateCodexAudioFile(localPath, ext);
        if (validSize <= 0) {
          continue;
        }
      }
      const maxBytes = Math.min(
        MAX_NATIVE_AUDIO_BYTES,
        MAX_ANTIGRAVITY_TOTAL_ATTACHMENT_BYTES - totalBytes,
      );
      const bytes = await readBoundedFileBytes(localPath, maxBytes);
      if (!bytes) {
        continue;
      }
      totalBytes += bytes.length;
      blocks.push({
        type: "audio",
        data: bytes.toString("base64"),
        mimeType: declaredAudio,
      });
      continue;
    }

    if (
      normalizeMimeType(attachment.mime_type) === "application/pdf" &&
      promptCapabilities.embeddedContext === true
    ) {
      try {
        const stat = await fs.stat(localPath);
        if (
          !stat.isFile() ||
          stat.size <= 0 ||
          totalBytes + stat.size > MAX_ANTIGRAVITY_TOTAL_ATTACHMENT_BYTES
        ) {
          continue;
        }
        totalBytes += stat.size;
        blocks.push({
          type: "resource_link",
          uri: pathToFileURL(localPath).href,
          name: attachment.name?.trim() || path.basename(localPath),
          mimeType: "application/pdf",
          size: stat.size,
        });
      } catch {
        continue;
      }
    }
  }

  return blocks;
}
