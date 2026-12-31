/** Side-effect import for the worker entry point: the variables file is read before other modules load. */
import { loadEnv } from "@/core/env";

loadEnv();
