/** Which broker a holding came from, inferred from the name prefix its importer adds. */
export function holdingSourceGroup(securityName: string): 'viac' | 'saxo' | 'ibkr' | 'yuh' {
  if (securityName.startsWith('VIAC ')) return 'viac';
  if (securityName.startsWith('Saxo ')) return 'saxo';
  if (securityName.startsWith('IBKR ')) return 'ibkr';
  return 'yuh';
}
