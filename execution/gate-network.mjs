import { Agent, setGlobalDispatcher } from "undici";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";

const localAddress = readFileSync(join(homedir(),"gate-io","source-ip"),"utf8").trim();
if (!isIPv4(localAddress) || !Object.values(networkInterfaces()).flat().some(n=>n.address===localAddress))
  throw Error("Gate source address is not available");
setGlobalDispatcher(new Agent({localAddress,connect:{family:4}}));
