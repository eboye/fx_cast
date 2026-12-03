#ifndef DNS_SD_UTILS_H_
#define DNS_SD_UTILS_H_

#include <cstdio>
#include <string>

#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <net/if.h>
#include <netdb.h>
#include <netinet/in.h>
#endif

/** Defer-cleanup util class. */
template <typename F> struct [[nodiscard]] ScopeGuard {
    F fn;
    ~ScopeGuard() { fn(); }
};

#ifdef DNS_SD_DEBUG
#define DEBUG_LOG(fmt, ...) std::fprintf(stderr, "[dns_sd] " fmt "\n", ##__VA_ARGS__)
#else
#define DEBUG_LOG(fmt, ...) ((void)0)
#endif

#define ERROR_LOG(fmt, ...) std::fprintf(stderr, "[dns_sd] " fmt "\n", ##__VA_ARGS__)

/**
 * Formats an IPv6 socket address. Link-local addresses (fe80::/10) are only
 * reachable through a specific interface, so the zone index is appended
 * (`fe80::1%en0`); without it, connecting fails with EHOSTUNREACH (#309).
 */
inline std::string format_ipv6(const sockaddr_in6* addr)
{
    char buf[INET6_ADDRSTRLEN];
    if (!inet_ntop(AF_INET6, &addr->sin6_addr, buf, sizeof(buf)))
        return {};

    std::string out = buf;
    if (IN6_IS_ADDR_LINKLOCAL(&addr->sin6_addr) && addr->sin6_scope_id != 0) {
#ifdef _WIN32
        // libuv parses Windows zone IDs as numeric interface indexes.
        out += "%" + std::to_string(addr->sin6_scope_id);
#else
        char ifname[IF_NAMESIZE];
        if (if_indextoname(addr->sin6_scope_id, ifname))
            out += std::string("%") + ifname;
        else
            out += "%" + std::to_string(addr->sin6_scope_id);
#endif
    }
    return out;
}

/** Resolves a hostname to IPv4/v6 address strings via getaddrinfo. */
inline void resolve_addresses(
    const std::string& hostname, std::string& out_ipv4, std::string& out_ipv6)
{
    addrinfo hints { .ai_family = AF_UNSPEC, .ai_socktype = SOCK_STREAM };
    addrinfo* result = nullptr;
    if (getaddrinfo(hostname.c_str(), nullptr, &hints, &result) != 0)
        return;

    // Prefer a routable IPv6 address, falling back to link-local.
    bool ipv6_is_link_local = false;

    for (addrinfo* p = result; p; p = p->ai_next) {
        if (p->ai_family == AF_INET && out_ipv4.empty()) {
            char buf[INET_ADDRSTRLEN];
            auto* addr = reinterpret_cast<sockaddr_in*>(p->ai_addr);
            if (inet_ntop(AF_INET, &addr->sin_addr, buf, sizeof(buf)))
                out_ipv4 = buf;
        } else if (p->ai_family == AF_INET6
            && (out_ipv6.empty() || ipv6_is_link_local)) {
            auto* addr = reinterpret_cast<sockaddr_in6*>(p->ai_addr);
            bool link_local = IN6_IS_ADDR_LINKLOCAL(&addr->sin6_addr);
            if (!out_ipv6.empty() && link_local)
                continue;

            std::string formatted = format_ipv6(addr);
            if (!formatted.empty()) {
                out_ipv6 = formatted;
                ipv6_is_link_local = link_local;
            }
        }
    }
    freeaddrinfo(result);
}

#endif // DNS_SD_UTILS_H_
