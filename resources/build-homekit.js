const fs = require("node:fs")
const path = require("node:path")
const { execFileSync } = require("node:child_process")

// Build the accessory in-process. The installed app needs neither Go nor a
// second executable, and no pairing state is ever part of the build.
function buildHomeKit(destination) {
    const cwd = path.join(__dirname, "..", "native", "homekit")
    const env = { ...process.env, CGO_ENABLED: "1", GOOS: "windows", GOARCH: "amd64" }
    const go = (...args) => execFileSync("go", args, {
        cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"]
    }).trim()

    console.log("Building the HomeKit accessory for Windows x64")
    fs.mkdirSync(destination, { recursive: true })
    const dll = path.join(destination, "twinkle-hap.dll")
    go("build", "-mod=readonly", "-buildvcs=false", "-trimpath", "-buildmode=c-shared",
        "-ldflags=-s -w", "-o", dll, ".")
    fs.rmSync(path.join(destination, "twinkle-hap.h"), { force: true })

    // Ship the license of each Go module actually linked for this platform.
    const licenses = new Map([["Go standard library", path.join(go("env", "GOROOT"), "LICENSE")]])
    const modules = go("list", "-mod=readonly", "-deps", "-f",
        "{{with .Module}}{{if not .Main}}{{.Path}}|{{.Dir}}{{end}}{{end}}", ".")
    for (const line of modules.split(/\r?\n/)) {
        if (!line) continue
        const [name, directory] = line.split("|")
        licenses.set(name, path.join(directory, "LICENSE"))
    }
    const notices = Array.from(licenses, ([name, file]) => name + "\n" + fs.readFileSync(file, "utf8"))
    fs.writeFileSync(path.join(destination, "LICENSES.txt"), notices.join("\n\n"))
}

if (require.main === module) buildHomeKit(path.resolve(__dirname, "../bin/homekit"))
module.exports = buildHomeKit
