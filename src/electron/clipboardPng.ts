import { clipboard } from 'electron';

/** The clipboard's picture as PNG, if it holds one; 'too-big' for one over
 *  `max` bytes, which isn't read. */
export async function readClipboardPng(
  max: number,
): Promise<Uint8Array | 'too-big' | null> {
  const items = await clipboard.read();
  const item = items.find(({ types }) => types.includes('image/png'));
  if (!item) return null;
  const blob = await item.getType('image/png');
  if (blob.size > max) return 'too-big';
  return new Uint8Array(await blob.arrayBuffer());
}
