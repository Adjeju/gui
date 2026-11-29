/** A stream's setup: its codec string for WebCodecs, and its parameter sets as Annex B. */
export interface H264Setup {
  codec: string
  parameterSets: Uint8Array
}

const START_CODE = [0, 0, 0, 1]

/** Reads an avcC record: what an encoder that writes lengths before its NAL units starts with. */
export function readAvcC(avcC: Uint8Array): H264Setup {
  const hex = (at: number) => (avcC[at] ?? 0).toString(16).padStart(2, '0')
  const out: number[] = []
  let at = 5
  // The sequence parameter sets, then the picture parameter sets; each count is a byte.
  for (const mask of [0x1f, 0xff]) {
    const count = (avcC[at++] ?? 0) & mask
    for (let i = 0; i < count; i++) {
      const length = ((avcC[at] ?? 0) << 8) | (avcC[at + 1] ?? 0)
      at += 2
      if (length === 0 || at + length > avcC.length) throw new Error('The avcC record is cut short')
      out.push(...START_CODE, ...avcC.subarray(at, at + length))
      at += length
    }
  }
  if (!out.length) throw new Error('The avcC record has no parameter sets')
  return { codec: `avc1.${hex(1)}${hex(2)}${hex(3)}`, parameterSets: new Uint8Array(out) }
}

/**
 * A packet of NAL units that each have a four-byte length, as Annex B, after `before`. Always
 * a copy: the encoder reuses the packet's memory.
 */
export function annexB(packet: Uint8Array, before: Uint8Array = new Uint8Array()): Uint8Array {
  const out = new Uint8Array(before.length + packet.length)
  out.set(before)
  out.set(packet, before.length)
  const view = new DataView(out.buffer)
  let at = before.length
  while (at < out.length) {
    if (at + 4 > out.length) throw new Error('The packet is cut short')
    const next = at + 4 + view.getUint32(at)
    if (next > out.length) throw new Error('The packet is cut short')
    out.set(START_CODE, at)
    at = next
  }
  return out
}
