var Stratum = require('stratum-pool');
var redis   = require('redis');
var net     = require('net');

var MposCompatibility = require('./mposCompatibility.js');
var ShareProcessor = require('./shareProcessor.js');

module.exports = function(logger){

    var _this = this;

    var poolConfigs  = JSON.parse(process.env.pools);
    var portalConfig = JSON.parse(process.env.portalConfig);

    var forkId = process.env.forkId;

    var pools = {};

    var proxySwitch = {};

    var redisClient = redis.createClient(portalConfig.redis.port, portalConfig.redis.host);
    if (portalConfig.redis.password) {
        redisClient.auth(portalConfig.redis.password);
    }
    redisClient.on('error', function(err){
        logger.error('Pool', 'Redis', 'Thread ' + (parseInt(forkId) + 1), 'Redis client error: ' + err);
    });

    // Dedicated subscriber for real-time miner broadcasts (PUBLISH <coin>:notify "...")
    var redisSub = redis.createClient(portalConfig.redis.port, portalConfig.redis.host);
    if (portalConfig.redis.password) {
        redisSub.auth(portalConfig.redis.password);
    }
    redisSub.on('error', function(err){
        logger.error('Pool', 'RedisSub', 'Thread ' + (parseInt(forkId) + 1), 'Redis subscriber error: ' + err);
    });
    redisSub.on('message', function(channel, message){
        if (!message) return;
        var suffix = ':notify';
        if (channel.slice(-suffix.length) !== suffix) return;
        var targetCoin = channel.slice(0, -suffix.length);
        var poolTarget = Object.keys(pools).filter(function(p){
            return p.toLowerCase() === targetCoin.toLowerCase();
        })[0];
        if (!poolTarget || !pools[poolTarget] || !pools[poolTarget].stratumServer) return;
        var sent = 0;
        if (typeof pools[poolTarget].stratumServer.broadcastMessage === 'function') {
            sent = pools[poolTarget].stratumServer.broadcastMessage(message);
        }
        logger.debug('Pool', poolTarget, 'Thread ' + (parseInt(forkId) + 1), 'Broadcast (' + sent + ' miners) | ' + message);
    });

    // Periodically snapshot connected authorized miners to Redis (<coin>:miners) for CLI inspection
    setInterval(function(){
        var field = 'thread-' + (parseInt(forkId) + 1);
        Object.keys(pools).forEach(function(coinName){
            var p = pools[coinName];
            if (!p || !p.stratumServer || typeof p.stratumServer.getStratumClients !== 'function') return;
            var clients = p.stratumServer.getStratumClients();
            var list = [];
            for (var id in clients) {
                var c = clients[id];
                if (!c || !c.authorized) continue;
                list.push({
                    worker: c.workerName || '',
                    ip: String(c.remoteAddress || '').replace(/^::ffff:/, ''),
                    diff: c.difficulty || 0
                });
            }
            var key = coinName.toLowerCase() + ':miners';
            redisClient.hset(key, field, JSON.stringify(list), function(){});
            redisClient.expire(key, 45, function(){});
        });
    }, 15000);
    //Handle messages from master process sent via IPC
    process.on('message', function(message) {
        switch(message.type){

            case 'banIP':
                for (var p in pools){
                    if (pools[p].stratumServer)
                        pools[p].stratumServer.addBannedIP(message.ip);
                }
                break;

            case 'blocknotify':

                var messageCoin = message.coin.toLowerCase();
                var poolTarget = Object.keys(pools).filter(function(p){
                    return p.toLowerCase() === messageCoin;
                })[0];

                if (poolTarget)
                    pools[poolTarget].processBlockNotify(message.hash, 'blocknotify script');

                break;

            // IPC message for pool switching
            case 'coinswitch':
                var logSystem = 'Proxy';
                var logComponent = 'Switch';
                var logSubCat = 'Thread ' + (parseInt(forkId) + 1);

                var switchName = message.switchName;

                var newCoin = message.coin;

                var algo = poolConfigs[newCoin].coin.algorithm;

                var newPool = pools[newCoin];
                var oldCoin = proxySwitch[switchName].currentPool;
                var oldPool = pools[oldCoin];
                var proxyPorts = Object.keys(proxySwitch[switchName].ports);

                if (newCoin == oldCoin) {
                    logger.debug(logSystem, logComponent, logSubCat, 'Switch message would have no effect - ignoring ' + newCoin);
                    break;
                }

                logger.debug(logSystem, logComponent, logSubCat, 'Proxy message for ' + algo + ' from ' + oldCoin + ' to ' + newCoin);

                if (newPool) {
                    oldPool.relinquishMiners(
                        function (miner, cback) {
                            // relinquish miners that are attached to one of the "Auto-switch" ports and leave the others there.
                            cback(proxyPorts.indexOf(miner.client.socket.localPort.toString()) !== -1)
                        },
                        function (clients) {
                            newPool.attachMiners(clients);
                        }
                    );
                    proxySwitch[switchName].currentPool = newCoin;

                    redisClient.hset('proxyState', algo, newCoin, function(error, obj) {
                        if (error) {
                            logger.error(logSystem, logComponent, logSubCat, 'Redis error writing proxy config: ' + JSON.stringify(err))
                        }
                        else {
                            logger.debug(logSystem, logComponent, logSubCat, 'Last proxy state saved to redis for ' + algo);
                        }
                    });

                }
                break;
        }
    });


    Object.keys(poolConfigs).forEach(function(coin) {

        var poolOptions = poolConfigs[coin];

        var logSystem = 'Pool';
        var logComponent = coin;
        var logSubCat = 'Thread ' + (parseInt(forkId) + 1);

        var handlers = {
            auth: function(){},
            share: function(){},
            diff: function(){}
        };

        //Functions required for MPOS compatibility
        if (poolOptions.mposMode && poolOptions.mposMode.enabled){
            var mposCompat = new MposCompatibility(logger, poolOptions);

            handlers.auth = function(port, workerName, password, authCallback){
                mposCompat.handleAuth(workerName, password, authCallback);
            };

            handlers.share = function(isValidShare, isValidBlock, data){
                mposCompat.handleShare(isValidShare, isValidBlock, data);
            };

            handlers.diff = function(workerName, diff){
                mposCompat.handleDifficultyUpdate(workerName, diff);
            }
        }

        //Functions required for internal payment processing
        else{

            var shareProcessor = new ShareProcessor(logger, poolOptions);

            handlers.auth = function(port, workerName, password, authCallback){
                if (poolOptions.validateWorkerUsername !== true)
                    authCallback(true);
                else {
                        pool.daemon.cmd('validateaddress', [String(workerName).split(".")[0]], function (results) {
                            var isValid = results.filter(function (r) {
                                if (r.response)
                                    return r.response.isvalid;
                                return false;
                            }).length > 0;
                            authCallback(isValid);
                        });
                    }
            };

            handlers.share = function(isValidShare, isValidBlock, data){
                shareProcessor.handleShare(isValidShare, isValidBlock, data);
            };
        }

        var authorizeFN = function (ip, port, workerName, password, callback) {
            handlers.auth(port, workerName, password, function(authorized){

                var authString = authorized ? 'Authorized' : 'Unauthorized ';

                logger.debug(logSystem, logComponent, logSubCat, authString + ' ' + workerName + ':' + password + ' [' + ip + ']');
                if (!authorized) {
                    callback({
                        error: null,
                        authorized: false,
                        disconnect: false
                    });
                    return;
                }
                var motdKey = poolOptions.coin.name.toLowerCase() + ':motd';
                redisClient.get(motdKey, function(err, motd){
                    callback({
                        error: null,
                        authorized: true,
                        disconnect: false,
                        message: (!err && motd) ? motd : null
                    });
                });
            });
        };


        var pool = Stratum.createPool(poolOptions, authorizeFN, logger);
        pool.on('share', function(isValidShare, isValidBlock, data){

            var shareData = JSON.stringify(data);

            if (data.blockHash && !isValidBlock)
                logger.debug(logSystem, logComponent, logSubCat, 'We thought a block was found but it was rejected by the daemon, share data: ' + shareData);

            else if (isValidBlock){
                logger.debug(logSystem, logComponent, logSubCat, ' ');
                logger.debug(logSystem, logComponent, logSubCat, ' ');
                logger.debug(logSystem, logComponent, logSubCat, '-----------------------------------------------------------------------------');
                logger.debug(logSystem, logComponent, logSubCat, 'Block found: ' + data.blockHash);
                logger.debug(logSystem, logComponent, logSubCat, '         by: ' + data.worker);
                logger.debug(logSystem, logComponent, logSubCat, '-----------------------------------------------------------------------------');
                logger.debug(logSystem, logComponent, logSubCat, ' ');
                logger.debug(logSystem, logComponent, logSubCat, ' ');
            }
            if (isValidShare) {
                if(data.shareDiff > 1000000000) {
                    logger.debug(logSystem, logComponent, logSubCat, 'Share was found with diff higher than 1.000.000.000!');
                //} else if(data.shareDiff > 1000000) {
                //    logger.debug(logSystem, logComponent, logSubCat, 'Share was found with diff higher than 1.000.000!');
                }
                var cleanIp = String(data.ip || '').replace(/^::ffff:/, '').padEnd(15);
                var fmtDiff = Number(data.difficulty).toFixed(3).padStart(6);
                var fmtShareDiff = Number(data.shareDiff).toFixed(3).padStart(6);
                logger.debug(logSystem, logComponent, logSubCat, 'Share OK | ' + cleanIp + ' | ' + fmtDiff + ' / ' + fmtShareDiff + ' | ' + data.worker);
            } else if (!isValidShare) {
                logger.debug(logSystem, logComponent, logSubCat, 'Share rejected: ' + shareData);
            }

            // handle the share
            handlers.share(isValidShare, isValidBlock, data);

            // send to master for pplnt time tracking
            process.send({type: 'shareTrack', thread:(parseInt(forkId)+1), coin:poolOptions.coin.name, isValidShare:isValidShare, isValidBlock:isValidBlock, data:data});

        }).on('difficultyUpdate', function(workerName, diff, prevDiff, ip){
            var cleanIp = String(ip || '').replace(/^::ffff:/, '').padEnd(15);
            var newDiffNum = Number(diff);
            var fmtNew = newDiffNum.toFixed(3).padStart(6);
            var diffBody;
            if (prevDiff != null && isFinite(prevDiff)) {
                var prevDiffNum = Number(prevDiff);
                var fmtPrev = prevDiffNum.toFixed(3).padStart(6);
                var arrow = newDiffNum > prevDiffNum ? '^' : (newDiffNum < prevDiffNum ? 'v' : '=');
                diffBody = fmtPrev + ' ' + arrow + ' ' + fmtNew;
            } else {
                diffBody = '       = ' + fmtNew;
            }
            logger.debug(logSystem, logComponent, logSubCat, 'Diff     | ' + cleanIp + ' | ' + diffBody + ' | ' + workerName);
            handlers.diff(workerName, diff);
        }).on('log', function(severity, text) {
            logger[severity](logSystem, logComponent, logSubCat, text);
        }).on('banIP', function(ip, worker){
            process.send({type: 'banIP', ip: ip});
        }).on('started', function(){
            _this.setDifficultyForProxyPort(pool, poolOptions.coin.name, poolOptions.coin.algorithm);
        });

        pool.start();
        pools[poolOptions.coin.name] = pool;
        redisSub.subscribe(poolOptions.coin.name.toLowerCase() + ':notify');
    });


    if (portalConfig.switching) {

        var logSystem = 'Switching';
        var logComponent = 'Setup';
        var logSubCat = 'Thread ' + (parseInt(forkId) + 1);

        var proxyState = {};

        //
        // Load proxy state for each algorithm from redis which allows NOMP to resume operation
        // on the last pool it was using when reloaded or restarted
        //
        logger.debug(logSystem, logComponent, logSubCat, 'Loading last proxy state from redis');



        /*redisClient.on('error', function(err){
            logger.debug(logSystem, logComponent, logSubCat, 'Pool configuration failed: ' + err);
        });*/

        redisClient.hgetall("proxyState", function(error, obj) {
            if (!error && obj) {
                proxyState = obj;
                logger.debug(logSystem, logComponent, logSubCat, 'Last proxy state loaded from redis');
            }

            //
            // Setup proxySwitch object to control proxy operations from configuration and any restored
            // state.  Each algorithm has a listening port, current coin name, and an active pool to
            // which traffic is directed when activated in the config.
            //
            // In addition, the proxy config also takes diff and varDiff parmeters the override the
            // defaults for the standard config of the coin.
            //
            Object.keys(portalConfig.switching).forEach(function(switchName) {

                var algorithm = portalConfig.switching[switchName].algorithm;

                if (!portalConfig.switching[switchName].enabled) return;


                var initalPool = proxyState.hasOwnProperty(algorithm) ? proxyState[algorithm] : _this.getFirstPoolForAlgorithm(algorithm);
                proxySwitch[switchName] = {
                    algorithm: algorithm,
                    ports: portalConfig.switching[switchName].ports,
                    currentPool: initalPool,
                    servers: []
                };


                Object.keys(proxySwitch[switchName].ports).forEach(function(port){
                    var f = net.createServer(function(socket) {
                        var currentPool = proxySwitch[switchName].currentPool;

                        logger.debug(logSystem, 'Connect', logSubCat, 'Connection to '
                            + switchName + ' from '
                            + socket.remoteAddress + ' on '
                            + port + ' routing to ' + currentPool);

                        if (pools[currentPool])
                            pools[currentPool].getStratumServer().handleNewClient(socket);
                        else
                            pools[initalPool].getStratumServer().handleNewClient(socket);

                    }).listen(parseInt(port), function() {
                        logger.debug(logSystem, logComponent, logSubCat, 'Switching "' + switchName
                            + '" listening for ' + algorithm
                            + ' on port ' + port
                            + ' into ' + proxySwitch[switchName].currentPool);
                    });
                    proxySwitch[switchName].servers.push(f);
                });

            });
        });
    }

    this.getFirstPoolForAlgorithm = function(algorithm) {
        var foundCoin = "";
        Object.keys(poolConfigs).forEach(function(coinName) {
            if (poolConfigs[coinName].coin.algorithm == algorithm) {
                if (foundCoin === "")
                    foundCoin = coinName;
            }
        });
        return foundCoin;
    };

    //
    // Called when stratum pool emits its 'started' event to copy the initial diff and vardiff
    // configuation for any proxy switching ports configured into the stratum pool object.
    //
    this.setDifficultyForProxyPort = function(pool, coin, algo) {

        logger.debug(logSystem, logComponent, algo, 'Setting proxy difficulties after pool start');

        Object.keys(portalConfig.switching).forEach(function(switchName) {
            if (!portalConfig.switching[switchName].enabled) return;

            var switchAlgo = portalConfig.switching[switchName].algorithm;
            if (pool.options.coin.algorithm !== switchAlgo) return;

            // we know the switch configuration matches the pool's algo, so setup the diff and
            // vardiff for each of the switch's ports
            for (var port in portalConfig.switching[switchName].ports) {

                if (portalConfig.switching[switchName].ports[port].varDiff)
                    pool.setVarDiff(port, portalConfig.switching[switchName].ports[port].varDiff);

                if (portalConfig.switching[switchName].ports[port].diff){
                    if (!pool.options.ports.hasOwnProperty(port))
                        pool.options.ports[port] = {};
                    pool.options.ports[port].diff = portalConfig.switching[switchName].ports[port].diff;
                }
            }
        });
    };
};
