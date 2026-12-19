$ErrorActionPreference = 'Stop'

$localRoot = Join-Path $PSScriptRoot '.local'
$mongod = Join-Path $localRoot 'mongod.exe'
$dbPath = Join-Path $localRoot 'mongo-preview'
$logPath = Join-Path $localRoot 'mongo-preview.log'
$bindIp = '127.0.0.1'
$port = 27028
$uri = "mongodb://${bindIp}:$port/incident_iq"

foreach ($file in 'storage.bson', 'WiredTiger.wt', '_mdb_catalog.wt') {
    if (-not (Test-Path -LiteralPath (Join-Path $dbPath $file) -PathType Leaf)) {
        throw "The existing IncidentIQ database is incomplete at $dbPath. Missing $file."
    }
}

function Test-Listener {
    $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
    return $listeners.Port -contains $port
}

function Confirm-IncidentIQMongo {
    # A TCP listener alone does not identify the MongoDB instance or its data directory.
    @'
import { realpathSync } from 'node:fs'
import mongoose from 'mongoose'

const [, , uri, expectedPath] = process.argv
const client = new mongoose.mongo.MongoClient(uri, { serverSelectionTimeoutMS: 5000 })
try {
    const admin = client.db().admin()
    const settings = await admin.command({ getCmdLineOpts: 1 })
    const actualPath = settings.parsed.storage?.dbPath
    if (!actualPath || realpathSync(actualPath).toLowerCase() !== realpathSync(expectedPath).toLowerCase()) {
        process.exitCode = 1
    }
} catch {
    process.exitCode = 1
} finally {
    await client.close()
}
'@ | node --input-type=module - $uri $dbPath

    if ($LASTEXITCODE -ne 0) {
        throw "Port $port is occupied, but the IncidentIQ MongoDB instance using $dbPath could not be verified."
    }
}

$mutex = New-Object System.Threading.Mutex($false, "Global\IncidentIQ-Mongo-$port")
$lockAcquired = $false
try {
    try {
        $lockAcquired = $mutex.WaitOne([TimeSpan]::FromSeconds(45))
    } catch [System.Threading.AbandonedMutexException] {
        $lockAcquired = $true
    }
    if (-not $lockAcquired) {
        throw "Timed out waiting for another IncidentIQ MongoDB startup."
    }

    Push-Location -LiteralPath $PSScriptRoot
    try {
        if (Test-Listener) {
            Confirm-IncidentIQMongo
            Write-Output "MongoDB is already running at $uri"
            return
        }

        if (-not (Test-Path -LiteralPath $mongod -PathType Leaf)) {
            throw "The bundled MongoDB executable is missing: $mongod"
        }

        $mongoArguments = @(
            '--dbpath', ('"{0}"' -f $dbPath)
            '--bind_ip', $bindIp
            '--port', "$port"
            '--logpath', ('"{0}"' -f $logPath)
            '--logappend'
        )
        $process = Start-Process -FilePath $mongod -ArgumentList $mongoArguments -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru
        $deadline = [DateTime]::UtcNow.AddSeconds(30)
        do {
            $process.Refresh()
            if ($process.HasExited) {
                throw "MongoDB exited with code $($process.ExitCode). See $logPath."
            }
            if (Test-Listener) {
                Confirm-IncidentIQMongo
                Write-Output "MongoDB PID $($process.Id) is running at $uri"
                return
            }
            Start-Sleep -Milliseconds 300
        } while ([DateTime]::UtcNow -lt $deadline)

        throw "MongoDB PID $($process.Id) did not start listening within 30 seconds. See $logPath."
    } finally {
        Pop-Location
    }
} finally {
    if ($lockAcquired) {
        $mutex.ReleaseMutex()
    }
    $mutex.Dispose()
}
