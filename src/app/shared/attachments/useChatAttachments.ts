import { useEffect, useRef, useState } from 'react';
import type { ClipboardEventHandler, DragEvent } from 'react';
import { checkImageCount, MAX_IMAGES } from '../../../../shared/ai/turnImages.js';
import { readImageFiles } from '../images/readImageFiles';

export interface ChatImageAttachment {
  id: string;
  name: string;
  url: string;
}

const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
const documentName = /\.(txt|md|csv|docx|pptx?|xlsx?|pdf)$/i;

export function useChatAttachments() {
  const [images, setImages] = useState<ChatImageAttachment[]>([]);
  const [documents, setDocuments] = useState<File[]>([]);
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const [dragDepth, setDragDepth] = useState(0);
  const locked = useRef(false);
  const revision = useRef(0);
  const nextId = useRef(0);
  useEffect(() => () => { revision.current++; }, []);

  function clear() {
    revision.current++;
    setDocuments([]);
    setImages([]);
    setError('');
    setReading(false);
  }

  function removeImage(id: string) {
    setImages((current) => current.filter((item) => item.id !== id));
    setError('');
  }

  async function addFiles(selected: readonly File[]) {
    if (!selected.length || reading || locked.current) return;
    const files = selected.filter(file => file.type.startsWith('image/'));
    const docs = selected.filter(file => !file.type.startsWith('image/'));
    if (docs.some(file => !documentName.test(file.name))) return setError('不支持此文件格式');
    const current = revision.current;
    setError('');
    try {
      checkImageCount(images.length + files.length);
      if (docs.length) setDocuments(existing => [...existing, ...docs]);
      if (!files.length) return;
      setReading(true);
      const urls = await readImageFiles(files);
      if (revision.current !== current) return;
      setImages((existing) => [...existing, ...files.map((file, index) => ({
        id: `${file.name}:${file.lastModified}:${nextId.current++}`, name: file.name, url: urls[index],
      }))]);
    } catch (cause) {
      if (revision.current === current) setError(cause instanceof Error ? cause.message : '读取图片失败');
    } finally {
      if (revision.current === current) setReading(false);
    }
  }

  const onPaste: ClipboardEventHandler<HTMLElement> = (event) => {
    const files = Array.from(event.clipboardData.files);
    if (!files.length) return;
    event.preventDefault();
    void addFiles(files);
  };

  // dragenter/dragleave 会在子元素之间成对触发，用计数判断是否真的离开了投放区。
  const dropProps = {
    onDragEnter: (event: DragEvent) => { if (hasFiles(event)) { event.preventDefault(); setDragDepth((depth) => depth + 1); } },
    onDragOver: (event: DragEvent) => { if (hasFiles(event)) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } },
    onDragLeave: (event: DragEvent) => { if (hasFiles(event)) setDragDepth((depth) => Math.max(0, depth - 1)); },
    onDrop: (event: DragEvent) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      setDragDepth(0);
      void addFiles(Array.from(event.dataTransfer.files));
    },
  };

  async function submit(send: (images?: readonly string[], files?: readonly { name: string; bytes: Uint8Array }[]) => void) {
    if (locked.current || reading || error) return false;
    locked.current = true;
    try {
      const current = revision.current;
      const urls = images.length ? images.map(item => item.url) : undefined;
      if (documents.length) {
        setReading(true);
        const files = await Promise.all(documents.map(async file => ({ name: file.name,
          bytes: new Uint8Array(await file.slice(0, 20 * 1024 * 1024 + 1).arrayBuffer()) })));
        if (current !== revision.current) return false;
        send(urls, files);
        setDocuments([]);
      } else send(urls);
      setImages([]);
      setError('');
      return true;
    } catch {
      setError('附件读取失败，请重新选择。');
      return false;
    } finally {
      setReading(false);
      locked.current = false;
    }
  }

  return {
    documents, removeDocument: (index: number) => setDocuments(current => current.filter((_, i) => i !== index)),
    images, error, reading, dragging: dragDepth > 0, hasAttachments: Boolean(images.length || documents.length), maxImages: MAX_IMAGES,
    addFiles, removeImage, clear, dismissError: () => setError(''), onPaste, dropProps, submit,
  };
}

export type ChatAttachments = ReturnType<typeof useChatAttachments>;
