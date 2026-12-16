type CandidateKey = {
  foundation: string;
  address: string;
  port: number;
  protocol: string;
  type: string;
};

export function v2ServerCandidateKey(line: string): CandidateKey | undefined {
  const match = /^(?:a=)?candidate:(\S+) \d+ (\S+) \d+ (\S+) (\d+) typ (srflx|relay)(?:\s|$)/i.exec(line.trim());
  if (!match) return undefined;
  const [, foundation, protocol, address, port, type] = match;
  return { foundation, protocol: protocol.toLowerCase(), address: address.toLowerCase(), port: Number(port), type: type.toLowerCase() };
}

export function v2LocalCandidateServer(key: CandidateKey, rows: any[]) {
  const eligible = rows.filter((row) => row.type === 'local-candidate' &&
    (row.candidateType ?? row.candidate_type) === key.type);
  const lowercase = (value: unknown) => typeof value === 'string' ? value.toLowerCase() : undefined;
  const sameAddress = (row: any) => lowercase(row.address ?? row.ip) === key.address;
  const sameProtocol = (row: any) => lowercase(row.protocol) === key.protocol;
  const exact = eligible.filter((row) => sameAddress(row) && row.port === key.port && sameProtocol(row));
  const matchingFoundation = (row: any) => row.foundation === key.foundation;
  const matches = exact.length ? exact : eligible.filter((row) =>
    (row.address == null && row.ip == null || sameAddress(row)) &&
    (row.port == null || row.port === key.port) &&
    (row.protocol == null || sameProtocol(row)) &&
    matchingFoundation(row));
  const preferred = matches.length > 1 ? matches.filter(matchingFoundation) : matches;
  const row = preferred.length === 1 ? preferred[0] : undefined;
  const url = typeof row?.url === 'string' && row.url.length > 0 ? row.url : undefined;
  const relayProtocol = typeof row?.relayProtocol === 'string' ? row.relayProtocol.toLowerCase() : undefined;
  return {
    ...(url && { url }),
    ...(relayProtocol && ['udp', 'tcp', 'tls'].includes(relayProtocol) && { relayProtocol }),
  };
}
