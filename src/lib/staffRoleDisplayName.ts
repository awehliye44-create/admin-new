/** Presentation only: stored role keys and permission assignments stay unchanged. */
export function staffRoleDisplayName(name: string): string {
  return name === 'Admin' ? 'Manager' : name;
}