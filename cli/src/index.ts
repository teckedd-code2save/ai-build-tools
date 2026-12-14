import { Command } from "commander";
import figlet from "figlet";
import pc from "picocolors";

import { VERSION } from "./constants.js";
import { registerSetupCommand } from "./commands/setup.js";
import { registerCheckCommand } from "./commands/check.js";
import { registerSkillsCommand } from "./commands/skills.js";
import { registerConfigureCommand } from "./commands/configure.js";
import { registerGenerateCommand } from "./commands/generate.js";
import { registerLoopCommand } from "./commands/loop.js";
import { log } from "./utils/logger.js";

function printBanner(): void {
  const banner = figlet.textSync("forge", {
    font: "Small",
    horizontalLayout: "default",
  });
  console.log(pc.cyan(banner));
  console.log(
    pc.dim(
      "  Forge Orchestrator CLI — skill setup in one command\n"
    )
  );
}

const program = new Command();

if(process.argv[2]!=="loop")printBanner();

program
  .name("forge")
  .description(
    "Set up the Forge skill ecosystem for your AI coding agent"
  )
  .version(VERSION, "-v, --version", "Output the current version");

registerSetupCommand(program);
registerCheckCommand(program);
registerSkillsCommand(program);
registerConfigureCommand(program);
registerGenerateCommand(program);
registerLoopCommand(program);

program.parseAsync(process.argv).catch((error: unknown) => {
  log.error(error instanceof Error ? error.message : "Forge could not finish the command.");
  process.exitCode ||= 1;
});
