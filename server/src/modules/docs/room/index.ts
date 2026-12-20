// Docs pages as rooms of the shared room engine (server/src/lib/live/room.ts). Docs keeps its names here: rooms
// default to its store, and its document model errors count as a transaction's own result.
import { isDomainError } from "../blocking.ts";
import { type RoomStore, Room as LiveRoom, Rooms as LiveRooms, addDomainErrors } from "../../../lib/live/room.ts";
import type { DocsStore } from "./store.ts";

export * from "../../../lib/live/room.ts";
export { isDomainError } from "../blocking.ts";

addDomainErrors(isDomainError);

export type Room<S extends RoomStore = DocsStore> = LiveRoom<S>;
export const Room = LiveRoom;
export type Rooms<S extends RoomStore = DocsStore> = LiveRooms<S>;
export const Rooms = LiveRooms;
