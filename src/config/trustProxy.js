// Cadena de proxies en producción: cliente → Cloudflare (borde de Render) →
// balanceador interno de Render → app. Cada salto agrega una IP al final de
// X-Forwarded-For y Render no limpia lo que manda el cliente, así que no se
// puede confiar en la primera entrada (sería falsificable) ni en la conexión
// (es una IP interna de Render que cambia en cada pedido).
//
// Express recorre X-Forwarded-For de derecha a izquierda saltando las IP en
// las que confiamos: redes privadas/internas y los rangos publicados de
// Cloudflare (https://www.cloudflare.com/ips/). La primera IP que no es de
// confianza es la del cliente real; lo que el cliente haya inventado queda a
// la izquierda y se ignora.
export const CLOUDFLARE_RANGES = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
  "2400:cb00::/32",
  "2606:4700::/32",
  "2803:f800::/32",
  "2405:b500::/32",
  "2405:8100::/32",
  "2a06:98c0::/29",
  "2c0f:f248::/32",
];

export const TRUSTED_PROXIES = [
  "loopback",
  "linklocal",
  "uniquelocal", // 10/8, 172.16/12, 192.168/16, fc00::/7
  "100.64.0.0/10", // red compartida (CGNAT) que usan algunos balanceadores
  ...CLOUDFLARE_RANGES,
];
