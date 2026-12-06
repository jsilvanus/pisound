import { EventEmitter } from 'node:events';
import {
  decodePacket,
  MSG_RECALL_PARAM_PRESET,
  MSG_SET,
  MSG_SET_PERCENT,
  MSG_SUBSCRIBE,
  MSG_SUBSCRIBE_PERCENT,
  VD_AUDIO,
} from '../protocol/london-di.js';
import type { SoundwebConnectionStatus } from '../types.js';

/**
 * In-memory simulator for BSS Soundweb London BLU-100.
 * Allows pisound to run in simulation mode without physical hardware.
 *
 * Keeps the last value written per object/parameter (SET and SET PERCENT). A SUBSCRIBE (0x89) or
 * SUBSCRIBE PERCENT (0x8E) is answered like the device does: a 'message' event carrying a
 * SET (0x88) or SET PERCENT (0x8D) body with the stored value (0 when never written).
 */
export class SoundwebSimulator extends EventEmitter {
  private status: SoundwebConnectionStatus = 'simulated';
  private readonly storedValues = new Map<string, number>();

  public getStatus(): SoundwebConnectionStatus {
    return this.status;
  }

  public async probe(): Promise<{ reachable: boolean; latencyMs: number; error?: string | undefined }> {
    return { reachable: true, latencyMs: 0 };
  }

  public connect(): void {
    this.status = 'simulated';
    this.emit('connected', { host: 'simulated', port: 1023 });
  }

  public disconnect(): void {
    this.status = 'disconnected';
    this.emit('status_change', 'disconnected');
  }

  public destroy(): void {
    this.disconnect();
    this.removeAllListeners();
  }

  public send(packet: Buffer): boolean {
    const body = decodePacket(packet);
    if (!body) return false;

    const msgType = body[0];
    const objId = body.subarray(4, 7);
    if (msgType === MSG_RECALL_PARAM_PRESET) {
      const presetId = body.readUInt32BE(1);
      this.emit('sim_preset', presetId);
    } else if (msgType === MSG_SET) {
      const paramId = body.readUInt16BE(7);
      const val = body.readUInt32BE(9);
      this.storedValues.set(storeKey(objId, paramId), val);
      const isMuted = val !== 0;
      this.emit('sim_mute', { objId, paramId, isMuted });
    } else if (msgType === MSG_SET_PERCENT) {
      const paramId = body.readUInt16BE(7);
      const scaledVal = body.readUInt32BE(9);
      this.storedValues.set(storeKey(objId, paramId), scaledVal);
      const volumePercent = Math.round(scaledVal / 65536);
      this.emit('sim_volume', { objId, paramId, volumePercent });
    } else if (msgType === MSG_SUBSCRIBE || msgType === MSG_SUBSCRIBE_PERCENT) {
      this.replyToSubscribe(body, msgType === MSG_SUBSCRIBE ? MSG_SET : MSG_SET_PERCENT);
    }

    return true;
  }

  /** Emits the current value of a subscribed parameter as a 13-byte SET / SET PERCENT body. */
  private replyToSubscribe(subscribeBody: Buffer, replyType: number): void {
    if (subscribeBody.length < 13) return;
    const reply = Buffer.alloc(13);
    reply[0] = replyType;
    subscribeBody.copy(reply, 1, 1, 3); // node id
    reply[3] = VD_AUDIO;
    subscribeBody.copy(reply, 4, 4, 7); // object id
    subscribeBody.copy(reply, 7, 7, 9); // parameter id
    const value = this.storedValues.get(storeKey(subscribeBody.subarray(4, 7), subscribeBody.readUInt16BE(7))) ?? 0;
    reply.writeUInt32BE(value, 9);
    this.emit('message', reply);
  }
}

function storeKey(objId: Buffer, paramId: number): string {
  return `${objId.toString('hex')}:${paramId}`;
}
