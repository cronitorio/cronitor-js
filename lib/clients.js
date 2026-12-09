// The clients of this process that can send events. Process-level events (uncaught exceptions,
// unhandled rejections) and automatic breadcrumbs are not made through a client, so they go by
// the options of each client registered here.
//
// A client is registered under the place it sends to. A program that creates a client for the
// same Error App again and again keeps one entry, the newest.
const registered = new Map();

function register(client, destination) {
    registered.delete(destination);
    registered.set(destination, client);
}

function all() {
    return Array.from(registered.values());
}

module.exports = { register, all };
