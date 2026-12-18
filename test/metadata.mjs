import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { test } from "node:test"
import pkg from "../package.json" with { type: "json" }
import registry from "../server.json" with { type: "json" }

test("the registry, package, binary and example refer to the same release", async () => {
  const [entry] = registry.packages
  assert.equal(registry.name, pkg.mcpName)
  assert.equal(registry.version, pkg.version)
  assert.ok(registry.description.length <= 100)
  assert.equal(pkg.repository.url, "git+" + registry.repository.url + ".git")
  assert.equal(entry.registryType, "npm")
  assert.equal(entry.identifier, pkg.name)
  assert.equal(entry.version, pkg.version)
  assert.equal(entry.transport.type, "stdio")
  assert.deepEqual(entry.environmentVariables.map(v => [v.name, v.isSecret, v.isRequired]), [["FREEAI_API_KEY", true, true]])
  const cli = await readFile(new URL("../" + pkg.bin[pkg.name], import.meta.url), "utf8")
  assert.ok(cli.startsWith("#!/usr/bin/env node\n"))
  const readme = await readFile(new URL("../README.md", import.meta.url), "utf8")
  assert.ok(readme.includes(pkg.name + "@" + pkg.version))
})

test("the standalone repository and npm package use the MIT license", async () => {
  const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"))
  const license = await readFile(new URL("../LICENSE", import.meta.url), "utf8")
  assert.equal(pkg.license, "MIT")
  assert.equal(lock.packages[""].license, pkg.license)
  assert.match(license, /^MIT License\n/)
  assert.match(license, /Copyright \(c\) 2026 FreeAI contributors/)
  assert.deepEqual(pkg.files, ["src/", "server.json"])
})
