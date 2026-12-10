// The API description the server reads from `/openapi.json`. Operations need ids `hello.*` to become MCP
// tools and CLI commands; `/api/v1/hello/ping` has none, so it stays out.
export const openapi = {
  openapi: "3.1.0",
  info: { title: "Hello", version: "0.1.0" },
  paths: {
    "/api/v1/hello/greetings": {
      get: {
        operationId: "hello.greetings_list",
        summary: "List greetings you sent or received (admins see all), and who the service sees calling",
        parameters: [{ name: "limit", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 200 } }],
        responses: { "200": { description: "Greetings", content: { "application/json": { schema: { $ref: "#/components/schemas/GreetingList" } } } } },
      },
      post: {
        operationId: "hello.greetings_create",
        summary: "Greet someone; they get a notification (needs hello:greet)",
        requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/NewGreeting" } } } },
        responses: { "201": { description: "Sent", content: { "application/json": { schema: { $ref: "#/components/schemas/Greeting" } } } } },
      },
    },
    "/api/v1/hello/ping": {
      get: { summary: "Public liveness check", responses: { "200": { description: "pong" } } },
    },
  },
  components: {
    schemas: {
      NewGreeting: {
        type: "object",
        required: ["to", "message"],
        properties: {
          to: { type: "string", description: "The person's id" },
          message: { type: "string", minLength: 1, maxLength: 500 },
        },
      },
      Greeting: {
        type: "object",
        properties: {
          id: { type: "string" },
          from_id: { type: "string" },
          from_name: { type: "string" },
          to_id: { type: "string" },
          to_name: { type: "string" },
          message: { type: "string" },
          created_at: { type: "string", format: "date-time" },
        },
      },
      Caller: {
        type: "object",
        description: "The caller as the X-Omz-Actor token named them",
        properties: {
          id: { type: "string" },
          email: { type: "string" },
          name: { type: "string" },
          type: { type: "string" },
          permissions: { type: "array", items: { type: "string" } },
        },
      },
      GreetingList: {
        type: "object",
        properties: {
          items: { type: "array", items: { $ref: "#/components/schemas/Greeting" } },
          next_cursor: { type: ["string", "null"] },
          caller: { $ref: "#/components/schemas/Caller" },
        },
      },
    },
  },
} as const;
