import { describe, expect, it } from 'vitest';
import { closeReason } from './closeReason';

describe('closeReason', () => {
  it('says why for each of the server codes, and whether a new room helps', () => {
    expect(closeReason(4001)).toEqual({ message: 'This room is full: 5 people at most.', newRoomHelps: true });
    expect(closeReason(4002)).toMatchObject({ newRoomHelps: false });
    expect(closeReason(4003)).toMatchObject({ newRoomHelps: true });
    expect(closeReason(4004)).toMatchObject({ newRoomHelps: false });
    expect(closeReason(4005)).toMatchObject({ newRoomHelps: false });
    expect(closeReason(4006)).toEqual({ message: 'This room expired after an hour without drawing.', newRoomHelps: true });
    expect(closeReason(4007)).toEqual({ message: 'This room closed after 24 hours.', newRoomHelps: true });
    expect(closeReason(4008)).toEqual({ message: 'This room is not open anymore.', newRoomHelps: true });
  });

  it('gives a general reason for another code of ours', () => {
    expect(closeReason(4050)).toEqual({ message: 'The server closed this room.', newRoomHelps: true });
  });

  it('stops on 1009 too: a drawing the server refuses as too big would be sent again on every reconnect', () => {
    expect(closeReason(1009)).toMatchObject({ newRoomHelps: true });
  });

  it('is null for an ordinary close (network, restart), so the tab reconnects', () => {
    for (const code of [undefined, 1000, 1006, 3999, 4100]) expect(closeReason(code)).toBeNull();
  });
});
