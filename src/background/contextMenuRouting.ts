/** Return the frame selected by a context-menu event, defaulting to the top frame. */
export function contextMenuFrameId(frameId: number | undefined): number {
  return typeof frameId === 'number' && Number.isInteger(frameId) && frameId >= 0 ? frameId : 0;
}
