'use strict';

var http = require('http');
var https = require('https');
var querystring = require('querystring');
var URL = require('url').URL;

/**
 * Minimal zero-dependency replacement for the deprecated `request` package.
 * Supports callback signature: (err, { statusCode, headers }, body).
 */
function httpRequest(urlOrOptions, callback) {
    var options = typeof urlOrOptions === 'string'
        ? { url: urlOrOptions, method: 'GET' }
        : Object.assign({}, urlOrOptions);

    var targetUrl;
    try {
        targetUrl = new URL(options.url || options.uri);
    } catch (err) {
        callback(err);
        return;
    }

    if (options.qs && typeof options.qs === 'object') {
        Object.keys(options.qs).forEach(function (k) {
            targetUrl.searchParams.set(k, String(options.qs[k]));
        });
    }

    var method = (options.method || 'GET').toUpperCase();
    var headers = Object.assign({}, options.headers);
    var bodyData = null;

    if (options.form && typeof options.form === 'object') {
        bodyData = querystring.stringify(options.form);
        if (!headers['Content-Type'] && !headers['content-type']) {
            headers['Content-Type'] = 'application/x-www-form-urlencoded';
        }
        headers['Content-Length'] = Buffer.byteLength(bodyData);
    }

    var isHttps = targetUrl.protocol === 'https:';
    var transport = isHttps ? https : http;
    var reqOpts = {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || (isHttps ? 443 : 80),
        path: targetUrl.pathname + targetUrl.search,
        method: method,
        headers: headers,
        timeout: options.timeout || 15000
    };
    if (isHttps && options.strictSSL === false) {
        reqOpts.rejectUnauthorized = false;
    }

    var req = transport.request(reqOpts, function (res) {
        var chunks = [];
        res.on('data', function (chunk) { chunks.push(chunk); });
        res.on('end', function () {
            var raw = Buffer.concat(chunks).toString('utf8');
            var body = raw;
            if (options.json) {
                try {
                    body = JSON.parse(raw);
                } catch (e) {
                    // leave raw string if response is not JSON
                }
            }
            callback(null, { statusCode: res.statusCode, headers: res.headers }, body);
        });
    });

    req.on('timeout', function () {
        req.destroy(new Error('Request timed out'));
    });

    req.on('error', function (err) {
        callback(err);
    });

    if (bodyData !== null) {
        req.write(bodyData);
    }
    req.end();
}

module.exports = httpRequest;
