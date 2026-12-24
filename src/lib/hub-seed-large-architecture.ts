/**
 * A large accepted Architecture for the tier's seed (AFK-14969): Fixture
 * estate, a chain of five restaurants, drawn as large as a large real
 * Architecture is, so each place a C4 view is drawn can be driven at that
 * size. Context draws 15 parts and 22 lines, Containers 30 parts (18 inside
 * the estate's boundary) and 57 lines, and Deployment 126 parts (108 parts
 * in 18 nodes: a cloud region and five near-identical sites) and 107 lines,
 * five of them from each site to the cloud region, so one place's drawing
 * reaches into another (AFK-14990).
 * A few rows' *What it is* cells run to several thousand characters. Nothing
 * here is real: what matters is the size and density, not the parts.
 */

/** A part as its view draws it and its row reads it. */
interface Part {
  alias: string;
  /** The C4 call that draws it: `Person`, `Container`, `ContainerDb`… */
  call: string;
  name: string;
  /** Its technology, for a container. */
  techn?: string;
  what: string;
  evidence: string;
}

/** A line: from, to, its label and its technology. */
type Line = readonly [string, string, string, string];

const person = (alias: string, name: string, what: string): Part => ({ alias, call: "Person", name, what, evidence: "A person: none" });
const outside = (alias: string, name: string, what: string, host: string): Part => ({ alias, call: "System_Ext", name, what, evidence: `\`egress:${host}.example:443\`` });
const container = (alias: string, name: string, techn: string, what: string): Part => ({
  alias,
  call: "Container",
  name,
  techn,
  what,
  evidence: `\`image:estate/${alias}/Dockerfile\``,
});
const store = (alias: string, name: string, techn: string, what: string): Part => ({ ...container(alias, name, techn, what), call: "ContainerDb" });

const PEOPLE = [
  person("guests", "Guests", "Eat in, book tables and order for delivery"),
  person("staff", "Floor staff", "Take orders and payments at the till"),
  person("cooks", "Kitchen crew", "Cook from the orders on the screens"),
  person("managers", "Site managers", "Run a site: menus, stock and rotas"),
];
const OUTSIDE = [
  outside("payments", "Payments provider", "Takes card payments", "payments"),
  outside("mail", "Mail service", "Sends receipts and reorders", "mail"),
  outside("sms", "Text gateway", "Texts guests when an order is ready", "sms"),
  outside("couriers", "Delivery partner", "Carries orders to guests' doors", "couriers"),
  outside("books", "Accounting suite", "Keeps the estate's books", "books"),
  outside("payroll", "Payroll service", "Pays the staff for their hours", "payroll"),
  outside("bookings", "Table booking site", "Takes bookings for every site", "bookings"),
  outside("loyalty", "Loyalty scheme", "Keeps guests' points", "loyalty"),
];

const CONTEXT_PARTS: Part[] = [
  ...PEOPLE,
  person("drivers", "Supplier drivers", "Deliver stock to the back door"),
  { alias: "estate", call: "System", name: "Fixture estate platform", what: "Orders, kitchens, stock and rotas for five restaurants", evidence: "`image:estate/gateway/Dockerfile`" },
  ...OUTSIDE,
  outside("maps", "Map tiles", "Draws the delivery areas", "maps"),
];

const CONTEXT_LINES: Line[] = [
  ["guests", "estate", "Order and pay through", "HTTPS"],
  ["guests", "bookings", "Book tables on", "HTTPS"],
  ["guests", "loyalty", "Collect points with", "HTTPS"],
  ["staff", "estate", "Take orders on", "HTTPS"],
  ["staff", "payroll", "Clock in through", "HTTPS"],
  ["cooks", "estate", "Work orders from", "HTTPS"],
  ["managers", "estate", "Run sites from", "HTTPS"],
  ["managers", "books", "Reconcile takings in", "HTTPS"],
  ["managers", "payroll", "Approve hours in", "HTTPS"],
  ["drivers", "estate", "Book deliveries through", "HTTPS"],
  ["estate", "payments", "Charges cards through", "HTTPS"],
  ["estate", "mail", "Sends receipts through", "SMTP"],
  ["estate", "sms", "Texts guests through", "HTTPS"],
  ["estate", "couriers", "Hands deliveries to", "HTTPS"],
  ["estate", "books", "Posts takings to", "HTTPS"],
  ["estate", "payroll", "Sends hours to", "SFTP"],
  ["estate", "maps", "Draws delivery areas with", "HTTPS"],
  ["estate", "loyalty", "Awards points through", "HTTPS"],
  ["bookings", "estate", "Sends bookings to", "HTTPS"],
  ["couriers", "estate", "Reports drop-offs to", "HTTPS"],
  ["payments", "estate", "Reports settlements to", "HTTPS"],
  ["couriers", "guests", "Deliver orders to", "By bike"],
];

/** The estate's own containers, each with what it is. */
const OWN: Part[] = [
  container("till", "Till app", "React Native", "Takes orders and payments at the counter"),
  container("tables", "Table ordering", "Next.js", "Guests order and pay from their table"),
  container("office", "Back office", "Next.js", "Menus, stock, rotas and takings for managers"),
  container("gateway", "API gateway", "Envoy", "Every app's way in"),
  container("orders", "Order service", "Node 24", "Takes, prices and tracks orders"),
  container("menus", "Menu service", "Go 1.25", "Each site's menus and dishes"),
  container("pricing", "Pricing service", "Go 1.25", "Prices, offers and happy hours"),
  container("kitchen", "Kitchen service", "Node 24", "Routes dishes to the kitchen's stations"),
  container("screens", "Kitchen screens", "React", "Show each order to the cooks"),
  container("stock", "Stock service", "Kotlin", "Counts stock and reorders it"),
  container("rota", "Rota service", "Kotlin", "Shifts, hours and holidays"),
  container("payouts", "Payments adapter", "Node 24", "Talks to the payments provider"),
  container("notify", "Notifier", "Node 24", "Mails and texts guests and suppliers"),
  container("reports", "Reporting", "Python 3.13", "Takings, waste and labour by site"),
  store("ordersdb", "Orders store", "Postgres 18", "Orders, payments and receipts"),
  store("stockdb", "Stock store", "Postgres 18", "Stock, suppliers and rotas"),
  { ...container("bus", "Event bus", "NATS", "Orders, dishes and payments as they happen"), call: "ContainerQueue" },
  store("cache", "Menu cache", "Redis 8", "Menus and prices, read on every order"),
];

const CONTAINER_LINES: Line[] = [
  ["guests", "tables", "Orders from", "HTTPS"],
  ["guests", "bookings", "Book tables on", "HTTPS"],
  ["staff", "till", "Takes orders on", "HTTPS"],
  ["staff", "office", "Clocks in on", "HTTPS"],
  ["cooks", "screens", "Reads orders on", "HTTPS"],
  ["managers", "office", "Runs the site from", "HTTPS"],
  ["managers", "books", "Reconcile takings in", "HTTPS"],
  ["managers", "payroll", "Approve hours in", "HTTPS"],
  ["till", "gateway", "Calls", "HTTPS"],
  ["till", "payments", "Takes card payments through", "Card reader"],
  ["tables", "gateway", "Calls", "HTTPS"],
  ["tables", "loyalty", "Reads points from", "HTTPS"],
  ["office", "gateway", "Calls", "HTTPS"],
  ["office", "reports", "Opens reports in", "HTTPS"],
  ["screens", "kitchen", "Streams orders from", "WebSocket"],
  ["gateway", "orders", "Places orders with", "gRPC"],
  ["gateway", "menus", "Reads menus from", "gRPC"],
  ["gateway", "stock", "Reads stock from", "gRPC"],
  ["gateway", "rota", "Reads rotas from", "gRPC"],
  ["gateway", "reports", "Reads reports from", "HTTP"],
  ["orders", "ordersdb", "Reads and writes", "SQL"],
  ["orders", "pricing", "Prices orders with", "gRPC"],
  ["orders", "menus", "Checks dishes with", "gRPC"],
  ["orders", "bus", "Publishes orders on", "NATS"],
  ["orders", "payouts", "Takes payment through", "gRPC"],
  ["orders", "couriers", "Hands deliveries to", "HTTPS"],
  ["orders", "loyalty", "Awards points through", "HTTPS"],
  ["kitchen", "bus", "Takes orders from", "NATS"],
  ["kitchen", "ordersdb", "Marks dishes ready in", "SQL"],
  ["kitchen", "stock", "Draws ingredients from", "gRPC"],
  ["kitchen", "notify", "Tells guests their order is ready through", "gRPC"],
  ["menus", "cache", "Caches menus in", "RESP"],
  ["menus", "ordersdb", "Reads menus from", "SQL"],
  ["menus", "bus", "Publishes menu changes on", "NATS"],
  ["pricing", "cache", "Reads prices from", "RESP"],
  ["pricing", "menus", "Reads dishes from", "gRPC"],
  ["pricing", "bus", "Takes menu changes from", "NATS"],
  ["stock", "stockdb", "Reads and writes", "SQL"],
  ["stock", "bus", "Takes dishes sold from", "NATS"],
  ["stock", "notify", "Asks for reorder mails from", "gRPC"],
  ["stock", "menus", "Marks dishes sold out in", "gRPC"],
  ["rota", "stockdb", "Keeps rotas in", "SQL"],
  ["rota", "payroll", "Sends hours to", "SFTP"],
  ["rota", "notify", "Sends shift texts through", "gRPC"],
  ["payouts", "payments", "Charges cards through", "HTTPS"],
  ["payouts", "ordersdb", "Records payments in", "SQL"],
  ["payouts", "bus", "Publishes payments on", "NATS"],
  ["notify", "bus", "Takes events from", "NATS"],
  ["notify", "mail", "Sends receipts through", "SMTP"],
  ["notify", "sms", "Texts guests through", "HTTPS"],
  ["reports", "ordersdb", "Reads takings from", "SQL"],
  ["reports", "stockdb", "Reads stock from", "SQL"],
  ["reports", "books", "Posts takings to", "HTTPS"],
  ["reports", "bus", "Takes events from", "NATS"],
  ["couriers", "gateway", "Reports drop-offs to", "HTTPS"],
  ["bookings", "gateway", "Sends bookings to", "HTTPS"],
  ["payments", "gateway", "Reports settlements to", "HTTPS"],
];

/** The estate's sites, the five near-identical places its Deployment draws. */
const SITES = ["Harbour Street", "Market Square", "Old Mill", "Station Road", "Riverside"];

/** A site's parts, each a copy of one of the estate's containers: on the back office server, and on the kitchen rack. */
const SITE_SERVER: readonly (readonly [string, string])[] = [
  ["till", "Six tills on the counter"],
  ["tables", "Served to the tables' tablets"],
  ["office", "The manager's own copy"],
  ["gateway", "The site's own way in, offline too"],
  ["orders", "Takes orders while the line is down"],
  ["menus", "The site's menus, synced each night"],
  ["pricing", "The site's prices and offers"],
  ["stock", "Counts the site's stock"],
  ["payouts", "Bridges the card readers"],
  ["notify", "Queues texts while the line is down"],
  ["bus", "The site's own events"],
  ["cache", "Menus and prices for the tills"],
];
const SITE_RACK: readonly (readonly [string, string, string, string])[] = [
  ["Container", "kitchen", "Kitchen service", "Routes dishes to the stations"],
  ["Container", "screens1", "Hot line screen", "The grill and fryer orders"],
  ["Container", "screens2", "Cold line screen", "The salads and desserts orders"],
  ["Container", "printer", "Ticket printer bridge", "Prints the pass's tickets"],
  ["Container", "scanner", "Stock scanner", "Books deliveries in at the back door"],
  ["ContainerDb", "ordersdb", "Orders store", "Today's orders, kept on site"],
];
const SITE_LINES: Line[] = [
  ["till", "gateway", "Calls", "HTTPS"],
  ["tables", "gateway", "Calls", "HTTPS"],
  ["office", "gateway", "Calls", "HTTPS"],
  ["gateway", "orders", "Places orders with", "gRPC"],
  ["gateway", "menus", "Reads menus from", "gRPC"],
  ["gateway", "stock", "Reads stock from", "gRPC"],
  ["orders", "ordersdb", "Reads and writes", "SQL"],
  ["orders", "pricing", "Prices orders with", "gRPC"],
  ["orders", "bus", "Publishes orders on", "NATS"],
  ["orders", "payouts", "Takes payment through", "gRPC"],
  ["kitchen", "bus", "Takes orders from", "NATS"],
  ["screens1", "kitchen", "Streams orders from", "WebSocket"],
  ["screens2", "kitchen", "Streams orders from", "WebSocket"],
  ["printer", "kitchen", "Prints tickets from", "TCP"],
  ["scanner", "stock", "Books deliveries into", "gRPC"],
  ["menus", "cache", "Caches menus in", "RESP"],
  ["pricing", "cache", "Reads prices from", "RESP"],
  ["notify", "bus", "Takes events from", "NATS"],
];

/** The cloud region's parts: the estate's services in its cluster, and its databases beside them. */
const CLUSTER = ["gateway", "orders", "menus", "pricing", "kitchen", "stock", "rota", "payouts", "notify", "reports", "bus", "cache"];
const DATA: readonly (readonly [string, string, string, string])[] = [
  ["ContainerDb", "odb", "Orders store", "The primary"],
  ["ContainerDb", "odbs", "Orders store standby", "Streams from the primary"],
  ["ContainerDb", "sdb", "Stock store", "The primary"],
  ["ContainerDb", "sdbs", "Stock store standby", "Streams from the primary"],
  ["ContainerDb", "rdb", "Reporting replica", "Takings and stock, read by Reporting"],
  ["ContainerDb", "bk", "Backups", "Each store's WAL and nightly bases"],
];
const CLOUD_LINES: Line[] = [
  ["gateway_c", "orders_c", "Places orders with", "gRPC"],
  ["gateway_c", "menus_c", "Reads menus from", "gRPC"],
  ["gateway_c", "stock_c", "Reads stock from", "gRPC"],
  ["orders_c", "odb_c", "Reads and writes", "SQL"],
  ["orders_c", "bus_c", "Publishes orders on", "NATS"],
  ["odb_c", "odbs_c", "Streams to", "Postgres replication"],
  ["odb_c", "rdb_c", "Replicates to", "Logical replication"],
  ["odb_c", "bk_c", "Archives WAL to", "HTTPS"],
  ["stock_c", "sdb_c", "Reads and writes", "SQL"],
  ["sdb_c", "sdbs_c", "Streams to", "Postgres replication"],
  ["reports_c", "rdb_c", "Reads takings from", "SQL"],
  ["notify_c", "bus_c", "Takes events from", "NATS"],
];

const q = (s: string) => `"${s}"`;

/** A part's C4 call, indented. */
function draw(p: Part, indent: string): string {
  const args = [p.alias, q(p.name), ...(p.techn ? [q(p.techn)] : []), q(p.what)];
  return `${indent}${p.call}(${args.join(", ")})`;
}

const rel = ([from, to, label, techn]: Line) => `  Rel(${from}, ${to}, ${q(label)}, ${q(techn)})`;

/** The long cell a few rows carry, as a large real Architecture's do: about `sentences` × 150 characters. */
export function longWhat(name: string, sentences: number): string {
  const said = [
    `${name} runs at every one of the estate's five sites and in the cloud region, and each copy keeps working while its site's line is down.`,
    "A site's copy holds the day's work and sends it on once the line is back, in the order it was done, so nothing is counted twice.",
    "Its configuration comes from the back office each night, and a change made during service waits for the next night unless a manager sends it at once.",
  ];
  return Array.from({ length: sentences }, (_, i) => `${said[i % said.length]} (${i + 1})`).join(" ");
}

/** The parts' table beneath a view. */
function table(parts: Part[]): string[] {
  return ["| Alias | Name | What it is | Evidence |", "|---|---|---|---|", ...parts.map((p) => `| ${p.alias} | ${p.name} | ${p.what} | ${p.evidence} |`)];
}

/** A Deployment part, as each site and the cloud region copy the estate's containers. */
function copyOf(alias: string, suffix: string, what: string): Part {
  const own = OWN.find((p) => p.alias === alias)!;
  return { ...own, alias: `${alias}_${suffix}`, what, evidence: `\`workload:estate/deploy/${alias}.yaml#Deployment/${alias}\`` };
}

/** One site's node, its two nodes and their eighteen parts, and the parts it draws. */
function site(name: string, n: number): { lines: string[]; parts: Part[] } {
  const s = `s${n}`;
  const server = SITE_SERVER.map(([alias, what]) => copyOf(alias, s, what));
  const rack = SITE_RACK.map(([call, alias, label, what]) => ({ alias: `${alias}_${s}`, call, name: label, techn: "On site", what, evidence: `\`workload:estate/deploy/site/${alias}.yaml#Deployment/${alias}\`` }));
  const nodes: Part[] = [
    { alias: `site_${s}`, call: "Deployment_Node", name, techn: "A back room", what: `The ${name} site`, evidence: "A place: none" },
    { alias: `server_${s}`, call: "Deployment_Node", name: "Back office server", techn: "Linux", what: `The ${name} site's server`, evidence: "A place: none" },
    { alias: `rack_${s}`, call: "Deployment_Node", name: "Kitchen rack", techn: "Linux", what: `The ${name} kitchen's rack`, evidence: "A place: none" },
  ];
  const lines = [
    `  ${draw(nodes[0], "")} {`,
    `    ${draw(nodes[1], "")} {`,
    ...server.map((p) => draw(p, "      ")),
    "    }",
    `    ${draw(nodes[2], "")} {`,
    ...rack.map((p) => draw(p, "      ")),
    "    }",
    "  }",
  ];
  return { lines, parts: [...nodes, ...server, ...rack] };
}

/** The cloud region's node, its cluster and its databases, and the parts it draws. */
function cloud(): { lines: string[]; parts: Part[] } {
  const nodes: Part[] = [
    { alias: "cloud", call: "Deployment_Node", name: "A cloud region", techn: "Kubernetes", what: "Where every site's work is gathered", evidence: "A place: none" },
    { alias: "cluster", call: "Deployment_Node", name: "estate", techn: "Namespace", what: "The estate's services", evidence: "A place: none" },
    { alias: "data", call: "Deployment_Node", name: "Managed databases", techn: "Postgres 18", what: "The estate's stores", evidence: "A place: none" },
  ];
  const services = CLUSTER.map((alias) => copyOf(alias, "c", "The estate's own copy"));
  const stores = DATA.map(([call, alias, name, what]) => ({ alias: `${alias}_c`, call, name, techn: "Postgres 18", what, evidence: `\`workload:estate/deploy/data.yaml#Cluster/${alias}\`` }));
  const lines = [
    `  ${draw(nodes[0], "")} {`,
    `    ${draw(nodes[1], "")} {`,
    ...services.map((p) => draw(p, "      ")),
    "    }",
    `    ${draw(nodes[2], "")} {`,
    ...stores.map((p) => draw(p, "      ")),
    "    }",
    "  }",
  ];
  return { lines, parts: [...nodes, ...services, ...stores] };
}

/** Fixture estate's Architecture, as its accepted document holds it. */
export function largeArchitecture(): string {
  const containerParts = [...PEOPLE, ...OUTSIDE, ...OWN];
  // A few rows run long, as a large real Architecture's do.
  for (const [alias, sentences] of [["orders", 40], ["gateway", 24], ["stock", 12]] as const) {
    const part = OWN.find((p) => p.alias === alias)!;
    containerParts[containerParts.indexOf(part)] = { ...part, what: longWhat(part.name, sentences) };
  }
  const places = [cloud(), ...SITES.map((name, i) => site(name, i + 1))];
  const siteLines = SITES.flatMap((_, i) => SITE_LINES.map(([from, to, label, techn]) => [`${from}_s${i + 1}`, `${to}_s${i + 1}`, label, techn] as const));
  // Each site sends its day's work on to the cloud region once its line is back.
  const sentOn = SITES.map((_, i): Line => [`bus_s${i + 1}`, "bus_c", "Sends the day's work to", "NATS"]);
  return [
    "# Architecture",
    "",
    "Fixture estate's: a chain of five restaurants, drawn as large as a large real Architecture (AFK-14969). Nothing here is real.",
    "",
    "## Context",
    "```mermaid",
    "C4Context",
    "  title Fixture estate: who uses it and what it talks to",
    ...CONTEXT_PARTS.map((p) => draw(p, "  ")),
    ...CONTEXT_LINES.map(rel),
    "```",
    "",
    ...table(CONTEXT_PARTS),
    "",
    "## Containers",
    "```mermaid",
    "C4Container",
    "  title Fixture estate: what it runs and stores",
    ...[...PEOPLE, ...OUTSIDE].map((p) => draw(p, "  ")),
    '  System_Boundary(estate, "Fixture estate platform") {',
    ...OWN.map((p) => draw(p, "    ")),
    "  }",
    ...CONTAINER_LINES.map(rel),
    "```",
    "",
    ...table(containerParts),
    "",
    "## Deployment",
    "```mermaid",
    "C4Deployment",
    "  title Fixture estate: where each part runs",
    ...places.flatMap((p) => p.lines),
    ...[...CLOUD_LINES, ...siteLines, ...sentOn].map(rel),
    "```",
    "",
    ...table(places.flatMap((p) => p.parts)),
  ].join("\n");
}
