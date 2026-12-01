import { cellRegistries } from "../cells/gateway-config";
import { getCell } from "../store/bound/cells";
import { getClient } from "../store/bound/clients";
import { baseHostsShown } from "./base-list";

/** afk's base list as the cell serving a client is sent it (AFK-2149): without the public registries its own replace, where it has them. */
export async function clientBaseHosts(clientId: string): Promise<string[]> {
  const cellId = (await getClient(clientId))?.cellId ?? null;
  return baseHostsShown(cellId ? cellRegistries(await getCell(cellId)) : null);
}
