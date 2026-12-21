import http from 'node:http';

export function createApp(): http.RequestListener {
  return (_req, res) => {
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ status: 'ok' }));
  };
}
