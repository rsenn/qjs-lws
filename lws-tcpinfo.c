/*
 * Kernel TCP statistics of a socket (doc/DESIGN.md "Socket metering").
 * The struct tcp_info of <linux/tcp.h> is used because glibc's copy in
 * <netinet/tcp.h> ends before tcpi_bytes_sent, so this file must not
 * include <netinet/tcp.h>.
 */
#include "lws-tcpinfo.h"

#ifdef __linux__
#include <sys/types.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <linux/tcp.h>
#include <stddef.h>
#include <string.h>

/* ss(8) names, indexed by tcpi_state (TCP_ESTABLISHED = 1 ...) */
static const char* const tcp_state_names[] = {
  "UNKNOWN",
  "ESTAB",
  "SYN-SENT",
  "SYN-RECV",
  "FIN-WAIT-1",
  "FIN-WAIT-2",
  "TIME-WAIT",
  "UNCONN",
  "CLOSE-WAIT",
  "LAST-ACK",
  "LISTEN",
  "CLOSING",
};

/* Fills out for the TCP socket fd. Returns 0, or -1 when the kernel has
   no TCP_INFO for fd (not a TCP socket, closed fd). Counters the running
   kernel is too old to report stay 0. */
int
lwsjs_tcpinfo(int fd, struct lwsjs_tcpinfo* out) {
  struct tcp_info info;
  socklen_t len = sizeof(info);

  memset(&info, 0, sizeof(info));

  if(getsockopt(fd, IPPROTO_TCP, TCP_INFO, &info, &len) == -1)
    return -1;

  out->state = info.tcpi_state < sizeof(tcp_state_names) / sizeof(*tcp_state_names) ? tcp_state_names[info.tcpi_state] : tcp_state_names[0];
  out->bytes_sent = len >= offsetof(struct tcp_info, tcpi_bytes_sent) + sizeof(info.tcpi_bytes_sent) ? info.tcpi_bytes_sent : 0;
  out->bytes_received = len >= offsetof(struct tcp_info, tcpi_bytes_received) + sizeof(info.tcpi_bytes_received) ? info.tcpi_bytes_received : 0;
  out->rtt_ms = info.tcpi_rtt / 1000.0;

  return 0;
}
#else
/* no TCP_INFO outside Linux */
int
lwsjs_tcpinfo(int fd, struct lwsjs_tcpinfo* out) {
  return -1;
}
#endif
