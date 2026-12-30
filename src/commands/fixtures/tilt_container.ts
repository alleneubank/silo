import { readFileSync } from "node:fs";
import { addObject } from "./docker";

/** The Compose container and network that Tilt would start, as described in the file `planned-container`. */
const { name, port, compose, ...rest } = JSON.parse(readFileSync("planned-container", "utf8"));
const labels = { "com.docker.compose.project": compose };
const engine = process.env.SILO_FAKE_DOCKER!;
addObject(engine, "container", name, { labels, ports: port ? { "80/tcp": [{ HostPort: port }] } : {}, ...rest });
addObject(engine, "network", `${compose}_default`, { labels });
