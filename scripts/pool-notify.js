#!/usr/bin/env node
'use strict';

/**
 * Interactive CLI tool for ukkey3-nomp:
 *   1) Real-time broadcast to connected miners (Redis PUBLISH <coin>:notify)
 *   2) Set/update connection MOTD (Redis SET <coin>:motd)
 *   3) Clear MOTD (Redis DEL <coin>:motd)
 *   4) Refresh current MOTD
 *   5) List currently connected miners (Redis HGETALL <coin>:miners)
 *
 * Uses only Node stdlib (readline/fs/path) + existing `redis` package.
 */

var fs = require('fs');
var path = require('path');
var readline = require('readline');
var redis = require('redis');

var BASE_DIR = path.resolve(__dirname, '..');
var CONFIG_PATH = path.join(BASE_DIR, 'config.json');
var POOL_CONFIGS_DIR = path.join(BASE_DIR, 'pool_configs');

function loadConfig() {
    var raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    // Strip JSON comments used by NOMP config.json
    var cleaned = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
    return JSON.parse(cleaned);
}

function loadEnabledCoins() {
    if (!fs.existsSync(POOL_CONFIGS_DIR)) return ['kotax', 'ukkeycoin'];
    var files = fs.readdirSync(POOL_CONFIGS_DIR).filter(function(f) {
        return f.endsWith('.json');
    });
    var coins = [];
    files.forEach(function(f) {
        try {
            var raw = fs.readFileSync(path.join(POOL_CONFIGS_DIR, f), 'utf8');
            var cleaned = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|\s)\/\/.*$/gm, '$1');
            var cfg = JSON.parse(cleaned);
            if (cfg.enabled !== false && cfg.coin) {
                var name = path.basename(cfg.coin, '.json').toLowerCase();
                coins.push(name);
            }
        } catch (e) {
            // Skip unreadable config file
        }
    });
    return coins.length ? coins.sort() : ['kotax', 'ukkeycoin'];
}

function createRedisClient(portalConfig) {
    var r = portalConfig.redis || { host: '127.0.0.1', port: 6379 };
    var client = redis.createClient(r.port, r.host);
    if (r.password) client.auth(r.password);
    client.on('error', function(err) {
        console.error('[Redis Error]', err.message || err);
    });
    return client;
}

function ask(rl, prompt) {
    return new Promise(function(resolve) {
        rl.question(prompt, function(answer) {
            resolve(String(answer || '').trim());
        });
    });
}

function getMotd(client, coin) {
    return new Promise(function(resolve) {
        client.get(coin + ':motd', function(err, val) {
            resolve(!err && val ? val : null);
        });
    });
}

function setMotd(client, coin, msg) {
    return new Promise(function(resolve, reject) {
        client.set(coin + ':motd', msg, function(err) {
            if (err) return reject(err);
            resolve();
        });
    });
}

function delMotd(client, coin) {
    return new Promise(function(resolve, reject) {
        client.del(coin + ':motd', function(err, count) {
            if (err) return reject(err);
            resolve(count || 0);
        });
    });
}

function publishMsg(client, coin, msg) {
    return new Promise(function(resolve, reject) {
        client.publish(coin + ':notify', msg, function(err, subs) {
            if (err) return reject(err);
            resolve(subs || 0);
        });
    });
}

function getMiners(client, coin) {
    return new Promise(function(resolve) {
        client.hgetall(coin + ':miners', function(err, obj) {
            if (err || !obj) return resolve([]);
            var rows = [];
            Object.keys(obj).sort().forEach(function(threadKey) {
                try {
                    var arr = JSON.parse(obj[threadKey]);
                    if (Array.isArray(arr)) {
                        arr.forEach(function(m) {
                            rows.push({
                                thread: threadKey.replace('thread-', 'T'),
                                ip: String(m.ip || ''),
                                diff: Number(m.diff || 0),
                                worker: String(m.worker || '')
                            });
                        });
                    }
                } catch (e) {}
            });
            rows.sort(function(a, b) {
                return b.diff - a.diff || a.worker.localeCompare(b.worker);
            });
            resolve(rows);
        });
    });
}

async function askMessage(rl) {
    console.log('Message (max 10 lines; press Enter on an empty line to finish):');
    var lines = [];
    while (lines.length < 10) {
        var line = await ask(rl, lines.length === 0 ? '> ' : '| ');
        if (!line) break;
        lines.push(line.replace(/[\r\n]+/g, ' ').trim());
    }
    return lines.join('\n');
}

async function selectTargets(rl, coins) {
    console.log('\nTarget coin:');
    coins.forEach(function(c, idx) {
        console.log('  [' + (idx + 1) + '] ' + c);
    });
    console.log('  [' + (coins.length + 1) + '] both / all');
    var ans = await ask(rl, 'Select [1-' + (coins.length + 1) + ']: ');
    var num = parseInt(ans, 10);
    if (num >= 1 && num <= coins.length) return [coins[num - 1]];
    if (num === coins.length + 1) return coins.slice();
    console.log('Invalid selection.');
    return null;
}

async function printMotds(client, coins) {
    console.log('\nCurrent MOTD:');
    for (var i = 0; i < coins.length; i++) {
        var c = coins[i];
        var motd = await getMotd(client, c);
        if (!motd) {
            console.log('  ' + c.padEnd(10) + ': (none)');
        } else {
            var lines = String(motd).split(/\r?\n/);
            console.log('  ' + c.padEnd(10) + ': ' + lines[0]);
            for (var j = 1; j < lines.length; j++) {
                console.log('  ' + ''.padEnd(10) + '  ' + lines[j]);
            }
        }
    }
}

async function main() {
    var portalConfig = loadConfig();
    var coins = loadEnabledCoins();
    var client = createRedisClient(portalConfig);
    var rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    });

    console.log('=== ukkey3 Pool Miner Notifier ===');

    while (true) {
        await printMotds(client, coins);
        console.log('\n1) 今つないでいる全員に即送信 (PUBLISH)');
        console.log('2) 接続時メッセージ (MOTD) を設定・更新 (SET)');
        console.log('3) MOTD を解除 (DEL)');
        console.log('4) 現在の MOTD を再表示');
        console.log('5) 接続中マイナー一覧を表示');
        console.log('6) 終了\n');

        var choice = await ask(rl, 'Select action [1-6]: ');

        if (choice === '6' || choice.toLowerCase() === 'q') {
            break;
        }

        if (choice === '4') {
            continue;
        }

        if (choice === '5') {
            var listTargets = await selectTargets(rl, coins);
            if (!listTargets) continue;
            for (var li = 0; li < listTargets.length; li++) {
                var lc = listTargets[li];
                var rows = await getMiners(client, lc);
                console.log('\n[' + lc + '] Connected authorized miners: ' + rows.length);
                if (rows.length === 0) {
                    console.log('  (none — wait ~15s after restart if just started)');
                } else {
                    rows.forEach(function(r) {
                        console.log(
                            '  ' + r.thread.padEnd(3) + ' | ' +
                            r.ip.padEnd(15) + ' | ' +
                            r.diff.toFixed(3).padStart(7) + ' | ' +
                            r.worker
                        );
                    });
                }
            }
            continue;
        }

        if (choice === '1' || choice === '2') {
            var targets = await selectTargets(rl, coins);
            if (!targets) continue;
            var msg = await askMessage(rl);
            if (!msg) {
                console.log('Empty message — cancelled.');
                continue;
            }
            console.log('\n--- Confirm ---');
            console.log('Action : ' + (choice === '1' ? 'PUBLISH (realtime broadcast)' : 'SET MOTD (on connect)'));
            console.log('Target : ' + targets.join(', '));
            console.log('Message:');
            msg.split('\n').forEach(function(l) {
                console.log('  ' + l);
            });
            var ok = await ask(rl, 'Proceed? [y/N]: ');
            if (ok.toLowerCase() !== 'y') {
                console.log('Cancelled.');
                continue;
            }
            for (var i = 0; i < targets.length; i++) {
                var c = targets[i];
                if (choice === '1') {
                    var subs = await publishMsg(client, c, msg);
                    console.log('  -> Published to ' + c + ':notify (' + subs + ' worker threads subscribed)');
                } else {
                    await setMotd(client, c, msg);
                    console.log('  -> Set ' + c + ':motd');
                }
            }
            continue;
        }

        if (choice === '3') {
            var delTargets = await selectTargets(rl, coins);
            if (!delTargets) continue;
            console.log('\n--- Confirm ---');
            console.log('Action : DEL MOTD');
            console.log('Target : ' + delTargets.join(', '));
            var delOk = await ask(rl, 'Proceed? [y/N]: ');
            if (delOk.toLowerCase() !== 'y') {
                console.log('Cancelled.');
                continue;
            }
            for (var j = 0; j < delTargets.length; j++) {
                var dc = delTargets[j];
                var n = await delMotd(client, dc);
                console.log('  -> Deleted ' + dc + ':motd (' + n + ' key)');
            }
            continue;
        }

        console.log('Invalid choice.');
    }

    rl.close();
    client.quit();
}

main().catch(function(err) {
    console.error('Fatal error:', err);
    process.exit(1);
});
