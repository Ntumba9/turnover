// The deployed entry point. Everything it does lives in src/http, compiled to
// dist by the build, so the deployed app runs the same code the tests drive.
import { bootstrap } from '../dist/http/lambda.js';

let ready;
function prepared() {
    ready ??= bootstrap();
    return ready;
}

export default {
    async fetch(request) {
        try {
            const handler = await prepared();
            return await handler(request);
        } catch (error) {
            const message = error instanceof Error ? error.message : 'unexpected error';
            return new Response(JSON.stringify({ error: message }), {
                status: 500,
                headers: { 'content-type': 'application/json; charset=utf-8' },
            });
        }
    },
};
