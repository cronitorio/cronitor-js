// Type definitions for @monitorio/sdk
// Project: https://github.com/cronitorio/cronitor-js
// Definitions by: Monitorio <https://monitor.io>

/// <reference types="node" />

export = Cronitor;
export as namespace Cronitor;

declare function Cronitor(config: Cronitor.CronitorConfig): Cronitor.CronitorInstance;
declare function Cronitor(apiKey?: string, config?: Cronitor.CronitorConfig): Cronitor.CronitorInstance;

declare namespace Cronitor {
    interface Factory {
        (config: CronitorConfig): CronitorInstance;
        (apiKey?: string, config?: CronitorConfig): CronitorInstance;
        MonitorNotCreated: typeof MonitorNotCreated;
        ConfigError: typeof ConfigError;
        InvalidMonitor: typeof InvalidMonitor;
        ErrorAppNotFound: typeof ErrorAppNotFound;
        ErrorGroupNotFound: typeof ErrorGroupNotFound;
    }
    const Monitorio: Factory;
    const Cronitor: Factory;
    // Main Cronitor instance
    interface CronitorInstance {
        _api: ApiConfig;
        Monitor: typeof Monitor;
        Event: typeof Event;
        ErrorApp: ErrorAppConstructor;
        ErrorGroup: ErrorGroupConstructor;
        path?: string;
        config?: any;

        /**
         * Generate a YAML config file from monitors in your Cronitor account
         */
        generateConfig(options?: ConfigOptions): Promise<boolean>;

        /**
         * Apply/sync monitors from a YAML config file to your Cronitor account
         */
        applyConfig(options?: ConfigOptions & { rollback?: boolean }): Promise<boolean>;

        /**
         * Validate a YAML config file without applying changes
         */
        validateConfig(options?: ConfigOptions): Promise<boolean>;

        /**
         * Read and parse a YAML config file
         */
        readConfig(options?: ConfigOptions & { output?: boolean }): Promise<boolean | any>;

        /**
         * Wrap a function with Cronitor telemetry (run/complete/fail pings) and optional error capture.
         * When the function throws or rejects, the returned promise rejects with the original error,
         * or resolves with undefined when `rethrow` is false.
         */
        wrap<T extends (...args: any[]) => any>(
            key: string,
            callback: T,
            options: WrapOptions & { rethrow: false }
        ): (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>> | undefined>;
        wrap<T extends (...args: any[]) => any>(
            key: string,
            callback: T,
            options?: WrapOptions
        ): (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>>>;
        /**
         * Without a key, the monitor key is `options.name`, or else the name of the function.
         * A function with neither throws a ConfigError.
         */
        wrap<T extends (...args: any[]) => any>(
            callback: T,
            options: NamedWrapOptions & { rethrow: false }
        ): (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>> | undefined>;
        wrap<T extends (...args: any[]) => any>(
            callback: T,
            options?: NamedWrapOptions
        ): (...args: Parameters<T>) => Promise<Awaited<ReturnType<T>>>;

        /**
         * Add Cronitor monitoring to a scheduler: node-cron, cron, or the Bun global.
         * Returns the library with monitored `schedule` (node-cron), `CronJob` (cron) or `cron` (Bun),
         * which keep the library's own signature. The monitor key of a job is its `name` option,
         * or else the name of its function. With Bun, `Bun.cron` itself is also replaced.
         */
        wraps<T>(lib: T): T;

        /**
         * Schedule a job with node-cron wrapper
         */
        schedule?(key: string, schedule: string, callback: () => void, options?: any): any;

        /**
         * Create a job with cron wrapper
         */
        job?(key: string, schedule: string, callback: () => void): any;

        /**
         * Generate a unique series ID for grouping related pings
         */
        newSeries(): string;

        /**
         * Set or clear the user attached to captured error events on the active scope.
         */
        setUser(user: User | null): void;

        /**
         * Set a tag on the active scope.
         */
        setTag(key: string, value: string | number | boolean): void;

        /**
         * Set multiple tags on the active scope.
         */
        setTags(tags: Record<string, string | number | boolean>): void;

        /**
         * Set or clear a named context object on the active scope.
         */
        setContext(name: string, context: Record<string, any> | null): void;

        /**
         * Set an extra value on the active scope.
         */
        setExtra(key: string, value: any): void;

        /**
         * Set multiple extra values on the active scope.
         */
        setExtras(extras: Record<string, any>): void;

        /**
         * Record a breadcrumb on the active scope.
         */
        addBreadcrumb(breadcrumb: Breadcrumb): void;

        /**
         * Run a sync or async callback in an isolated clone of the active scope.
         */
        withScope<T>(callback: (scope: Scope) => T): T;

        /**
         * Capture an exception and send it to Cronitor Error Tracking.
         * A value that is not an Error is sent as a synthetic exception with the capture call-site stack trace.
         * Returns the event ID if queued, or null if not sent. Never throws.
         */
        captureException(error: unknown, options?: CaptureOptions): string | null;

        /**
         * Capture a message and send it to Cronitor Error Tracking.
         * Returns the event ID if queued, or null if not sent. Never throws.
         */
        captureMessage(message: string, options?: CaptureOptions): string | null;

        /**
         * Wait for in-flight error-tracking envelopes to settle, up to timeoutMs (default 2000ms).
         * Resolves true if drained, false on timeout. Never throws.
         */
        flush(timeoutMs?: number): Promise<boolean>;

        /**
         * Instrument an Express 4 or 5 app with per-request scope isolation and error capture.
         * Call once after defining routes and before any custom error handlers.
         */
        setupExpressErrorHandler(app: ExpressLikeApp, options?: ExpressErrorHandlerOptions): void;
    }

    // Configuration
    interface CronitorConfig {
        apiVersion?: string;
        environment?: string;
        env?: string;
        timeout?: number;
        config?: string;
        /**
         * The ingest key of an Error App. Sends error events, and job pings when there is no API key.
         * Monitor sync and the REST API need an API key.
         */
        ingestKey?: string;
        /**
         * The host for pings and error events. Default `https://ingest.monitor.io`. EU accounts set
         * `https://eu.ingest.monitor.io` (`https://eu.cronitor.link` is treated the same).
         * A request that gets no HTTP response from one of these hosts is sent to the next one:
         * `ingest.monitor.io`, `cronitor.link`, then `monitor.io`; in the EU
         * `eu.ingest.monitor.io`, then `eu.cronitor.link`. Any other URL is the only host used.
         */
        ingestUrl?: string;
        ingestTimeout?: number;
        release?: string;
        captureExceptions?: boolean;
        maxBreadcrumbs?: number;
        beforeBreadcrumb?: (breadcrumb: Breadcrumb, hint?: BreadcrumbHint) => Breadcrumb | null;
        breadcrumbs?: boolean | BreadcrumbsOptions;
        captureUncaughtExceptions?: boolean;
        captureUnhandledRejections?: boolean;
        shutdownTimeout?: number;
        /**
         * Attach the call-site stack trace to `captureMessage` events. Default `false`.
         * With a stack, Cronitor groups message events by the call site and not by the message text.
         */
        attachStacktrace?: boolean;
        beforeSend?: (event: CaptureEvent, hint: EventHint) => CaptureEvent | null | Promise<CaptureEvent | null>;
        ignoreErrors?: Array<string | RegExp>;
        dedupe?: boolean;
        /**
         * Send personal data that the SDK collects on its own. Default `false`. While it is off, every value of a
         * query string is replaced by `[Filtered]`, and so are the e-mail and IP addresses in console breadcrumbs.
         * Integrations take it as the default for the personal data of a request (cookies, client address, body).
         */
        sendDefaultPii?: boolean;
    }

    interface ConfigOptions {
        path?: string;
        group?: string;
    }

    interface WrapOptions {
        captureExceptions?: boolean;
        rethrow?: boolean;
    }

    interface NamedWrapOptions extends WrapOptions {
        /** The monitor key. Defaults to the name of the function. */
        name?: string;
    }

    type CaptureLevel = 'fatal' | 'critical' | 'error' | 'warning' | 'warn' | 'info' | 'debug';

    type BreadcrumbLevel = CaptureLevel | 'log';

    interface User {
        id?: string | number;
        email?: string;
        username?: string;
        ip_address?: string;
        [key: string]: any;
    }

    interface Breadcrumb {
        timestamp?: number;
        type?: string;
        category?: string;
        level?: BreadcrumbLevel;
        message?: string;
        data?: Record<string, any>;
    }

    type BreadcrumbHint = Record<string, any>;

    interface BreadcrumbsOptions {
        console?: boolean;
        http?: boolean;
    }

    interface Scope {
        setUser(user: User | null): Scope;
        setTag(key: string, value: string | number | boolean): Scope;
        setTags(tags: Record<string, string | number | boolean>): Scope;
        setContext(name: string, context: Record<string, any> | null): Scope;
        setExtra(key: string, value: any): Scope;
        setExtras(extras: Record<string, any>): Scope;
        addBreadcrumb(breadcrumb: Breadcrumb): Scope;
    }

    interface EventHint {
        originalException?: unknown;
        event_id: string;
    }

    interface RequestEventData {
        method?: string;
        url?: string;
        query_string?: string;
        headers?: Record<string, string>;
        cookies?: Record<string, string>;
        data?: string;
    }

    /** Which request data an event carries. A key that is set wins over the client's `sendDefaultPii`. */
    interface ExpressRequestDataOptions {
        /** Request headers, credential headers and the URLs in header values filtered like the query string. Default `true`. */
        headers?: boolean;
        /** The `cookies` object and the `cookie` header, sensitive cookies filtered. Default: `sendDefaultPii`. */
        cookies?: boolean;
        /**
         * The query string. Default `true`. Every value is replaced by `[Filtered]` and the names stay;
         * with `sendDefaultPii` on, only the values of sensitive keys are replaced.
         */
        query?: boolean;
        /** `req.body`, at most 10 KB, sensitive keys of JSON and form bodies filtered. Default: `sendDefaultPii`. */
        body?: boolean;
        /**
         * `user.ip_address` and the headers that carry the address of the client or of proxies
         * (`x-forwarded-for`, `forwarded`, `x-real-ip` and the like). Default: `sendDefaultPii`.
         */
        ip?: boolean;
    }

    interface ExpressErrorHandlerOptions {
        /** Which errors are sent. Default: errors with no status or a status of 500 and above. */
        shouldHandleError?: (error: any) => boolean;
        /** `false` sends none of the request data. */
        requestData?: ExpressRequestDataOptions | false;
    }

    interface ExpressLikeApp {
        use: (...args: any[]) => any;
    }

    interface CaptureEvent {
        event_id: string;
        timestamp?: string;
        platform?: string;
        level?: string;
        server_name?: string;
        release?: string;
        environment?: string;
        transaction?: string;
        request?: RequestEventData;
        tags?: Record<string, string>;
        extra?: Record<string, any>;
        user?: User;
        contexts?: Record<string, Record<string, any>>;
        breadcrumbs?: Breadcrumb[];
        fingerprint?: string[];
        message?: { formatted: string };
        exception?: { values: any[] };
        sdk?: { name: string; version: string };
        [key: string]: any;
    }

    interface CaptureOptions {
        monitor?: string;
        series?: string;
        level?: CaptureLevel;
        tags?: Record<string, string | number | boolean>;
        extra?: Record<string, any>;
        fingerprint?: string | string[];
        env?: string;
        user?: User | null;
        contexts?: Record<string, Record<string, any> | null>;
    }

    interface ApiConfig {
        key: string;
        version: string | null;
        env: string | null;
        ingestTimeout: number;
        pingUrl: (key: string) => string;
        monitorUrl: (key?: string) => string;
        captureException: (error: unknown, options?: CaptureOptions) => string | null;
        captureMessage: (message: string, options?: CaptureOptions) => string | null;
        axios: any;
    }

    // Monitor class
    class Monitor {
        key: string;
        data: any;

        constructor(key: string);

        /**
         * Create or update one or more monitors
         */
        static put(data: MonitorConfig | MonitorConfig[], options?: PutOptions): Promise<Monitor | Monitor[]>;

        /**
         * Load monitor data from the API
         */
        loadData(): Promise<any>;

        /**
         * Send a ping/telemetry event
         */
        ping(params?: PingParams | string): Promise<boolean>;

        /**
         * Capture an exception bound to this monitor and its environment
         */
        captureException(error: unknown, options?: CaptureOptions): string | null;

        /**
         * Capture a message bound to this monitor and its environment
         */
        captureMessage(message: string, options?: CaptureOptions): string | null;

        /**
         * Pause alerting for a number of hours
         */
        pause(hours: number): Promise<boolean>;

        /**
         * Unpause alerting (alias for pause(0))
         */
        unpause(): Promise<boolean>;

        /**
         * Send an 'ok' ping to reset monitor to passing state
         */
        ok(params?: PingParams): Promise<boolean>;

        /**
         * Delete the monitor
         */
        delete(): Promise<boolean>;

        static readonly State: {
            RUN: 'run';
            COMPLETE: 'complete';
            FAIL: 'fail';
            OK: 'ok';
        };

        static readonly requestType: {
            JSON: 'json';
            YAML: 'yaml';
        };
    }

    type ErrorMonitorLevel = 'debug' | 'info' | 'warning' | 'error' | 'fatal';

    // Monitor configuration
    interface MonitorConfig {
        type?: 'job' | 'check' | 'heartbeat' | 'error';
        key: string;
        schedule?: string;
        assertions?: string[];
        notify?: string[];
        request?: {
            url: string;
            regions?: string[];
            method?: string;
            headers?: Record<string, string>;
            body?: string;
            timeout?: number;
            follow_redirects?: boolean;
        };
        /** For `type: 'error'` monitors: the error events the monitor watches. An omitted field matches everything. */
        error?: {
            apps?: string[];
            level?: ErrorMonitorLevel | ErrorMonitorLevel[];
            handled?: boolean;
            type?: string | string[];
            message?: string | string[];
        };
        tags?: string[];
        note?: string;
        grace_seconds?: number;
        realert_interval?: string;
        platform?: string;
        timezone?: string;
        environments?: string[];
        metadata?: Record<string, any>;
    }

    interface PutOptions {
        rollback?: boolean;
        format?: 'json' | 'yaml';
    }

    // Ping parameters
    interface PingParams {
        state?: 'run' | 'complete' | 'fail' | 'ok';
        message?: string;
        metrics?: {
            duration?: number;
            count?: number;
            error_count?: number;
            [key: string]: number | undefined;
        };
        series?: string;
        host?: string;
        env?: string;
        stamp?: number;
    }

    // Event class
    class Event {
        monitor: Monitor;
        intervalSeconds: number;
        intervalId: NodeJS.Timeout | null;

        constructor(key: string, options?: EventOptions);

        /**
         * Increment the tick counter
         */
        tick(count?: number): void;

        /**
         * Increment the error counter
         */
        error(): void;

        /**
         * Stop the event and flush remaining counts
         */
        stop(): Promise<boolean>;

        /**
         * Stop the event and send a fail ping
         */
        fail(message?: string | null): Promise<void>;
    }

    interface EventOptions {
        intervalSeconds?: number;
    }

    // ErrorApp REST resource
    interface ErrorAppData {
        key: string;
        name: string;
        ingest_key?: string;
        ingest_url?: string;
        [key: string]: any;
    }

    interface ErrorAppCreateOptions {
        name: string;
        [key: string]: any;
    }

    interface ErrorAppUpdateOptions {
        name?: string;
        [key: string]: any;
    }

    interface ErrorAppListOptions {
        page?: number;
        pageSize?: number;
        autoPaginate?: boolean;
    }

    interface ErrorApp {
        key: string;
        data: ErrorAppData | null;
        readonly ingest_key: string | undefined;
        readonly ingest_url: string | undefined;

        loadData(): Promise<ErrorAppData>;
        update(options: ErrorAppUpdateOptions): Promise<ErrorApp>;
        delete(): Promise<boolean>;
        rotateKey(): Promise<ErrorApp>;
    }

    interface ErrorAppConstructor {
        new (key: string): ErrorApp;
        create(options: ErrorAppCreateOptions): Promise<ErrorApp>;
        list(options?: ErrorAppListOptions): Promise<ErrorApp[]>;
    }

    // ErrorGroup REST resource
    interface ErrorGroupData {
        key: string;
        title?: string;
        status?: string;
        level?: string;
        [key: string]: any;
    }

    interface ErrorGroupListOptions {
        app?: string;
        env?: string;
        status?: string;
        level?: string;
        start?: string;
        end?: string;
        q?: string;
        orderBy?: string;
        page?: number;
        pageSize?: number;
        autoPaginate?: boolean;
    }

    interface ErrorGroupUpdateOptions {
        status: string;
        env?: string;
    }

    interface ErrorGroupEventsOptions {
        env?: string;
        app?: string;
        cursor?: string;
        limit?: number;
    }

    interface ErrorEventData {
        event_id: string;
        [key: string]: any;
    }

    interface ErrorGroupEventsResponse {
        data: ErrorEventData[];
        next_cursor?: string | null;
        [key: string]: any;
    }

    interface ErrorGroup {
        key: string;
        data: ErrorGroupData | null;

        loadData(): Promise<ErrorGroupData>;
        update(options: ErrorGroupUpdateOptions): Promise<ErrorGroup>;
        events(options?: ErrorGroupEventsOptions): Promise<ErrorGroupEventsResponse>;
        event(eventId: string): Promise<ErrorEventData>;
    }

    interface ErrorGroupConstructor {
        new (key: string): ErrorGroup;
        list(options?: ErrorGroupListOptions): Promise<ErrorGroup[]>;
    }

    // Error classes
    class MonitorNotCreated extends Error {
        constructor(message?: string);
    }

    class ConfigError extends Error {
        constructor(message?: string);
    }

    class InvalidMonitor extends Error {
        constructor(message?: string);
    }

    class ErrorAppNotFound extends Error {
        constructor(message?: string);
    }

    class ErrorGroupNotFound extends Error {
        constructor(message?: string);
    }
}
