var events = require('events');
var net = require('net');

var listener = module.exports = function listener(port){

    var _this = this;

    var emitLog = function(text){
        _this.emit('log', text);
    };


    this.start = function(){
        net.createServer(function(c) {

            var data = '';
            c.on('data', function (d) {
                data += d;
                if (data.length > 1048576) {
                    emitLog('CLI listener rejected oversized message');
                    c.destroy();
                    return;
                }
                if (data.slice(-1) === '\n') {
                    var raw = data;
                    data = '';
                    try {
                        var message = JSON.parse(raw);
                        _this.emit('command', message.command, message.params, message.options, function(replyMsg){
                            c.end(replyMsg);
                        });
                    }
                    catch(e){
                        emitLog('CLI listener failed to parse message ' + raw);
                        c.end('Invalid JSON command\n');
                    }
                }
            });
            c.on('end', function () {

            });
            c.on('error', function () {
                
            });

        }).listen(port, '127.0.0.1', function() {
            emitLog('CLI listening on port ' + port)
        });
    }

};

listener.prototype.__proto__ = events.EventEmitter.prototype;
