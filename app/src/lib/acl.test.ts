import { describe, expect, it } from 'vitest';

import {
  ACL_CUT_PREVIEW,
  aclCommandRuleDelta,
  aclDeleteImpact,
  aclDraft,
  aclGrantsAllCommands,
  aclGrantsNoCommands,
  aclJson,
  aclPasswordState,
  aclRulePreview,
  aclSearchText,
  aclSheetRows,
  canDelete,
  categoryRules,
  emptyAclForm,
  filterAclUsers,
  formOf,
  validateAclForm,
} from './acl';
import type { AclUser, ClientInfo } from './types';

function connected(patch: Partial<ClientInfo> = {}): ClientInfo {
  return {
    id: '1',
    addr: '10.0.0.7:52314',
    name: '',
    age: '12',
    idle: '1',
    flags: 'N',
    db: '0',
    cmd: 'GET',
    user: 'default',
    ...patch,
  };
}

function listed(patch: Partial<AclUser> = {}): AclUser {
  return {
    name: 'alice',
    enabled: true,
    nopass: false,
    passwordHashes: ['#1ec1c26b'],
    keyPatterns: ['cache:*'],
    channelPatterns: ['news'],
    commandRules: ['-@all', '+@read'],
    flags: [],
    ...patch,
  };
}

describe('formOf', () => {
  it('keeps every fact the listing showed and leaves the password blank', () => {
    const form = formOf(listed());
    expect(form).toEqual({
      name: 'alice',
      enabled: true,
      nopass: false,
      password: '',
      keyPatterns: ['cache:*'],
      channelPatterns: ['news'],
      commandRules: ['-@all', '+@read'],
    });
  });

  it('copies the lists rather than sharing the listing they came from', () => {
    const user = listed();
    formOf(user).keyPatterns.push('tmp:*');
    expect(user.keyPatterns).toEqual(['cache:*']);
  });
});

describe('aclDraft', () => {
  it('trims, drops blanks and folds exact duplicates', () => {
    const draft = aclDraft({
      name: '  alice  ',
      enabled: false,
      nopass: false,
      password: '  s3cret  ',
      keyPatterns: [' cache:* ', '', 'cache:*', '  '],
      channelPatterns: ['news'],
      commandRules: ['+@read', ' +@read ', '+get'],
    });
    expect(draft).toEqual({
      name: 'alice',
      enabled: false,
      nopass: false,
      password: 's3cret',
      keyPatterns: ['cache:*'],
      channelPatterns: ['news'],
      commandRules: ['+@read', '+get'],
    });
  });

  it('leaves the password out entirely when the account needs none', () => {
    const draft = aclDraft({ ...emptyAclForm(), name: 'bob', nopass: true, password: 'typed' });
    expect(draft.password).toBeNull();
  });

  it('keeps opposite rules apart', () => {
    const draft = aclDraft({ ...emptyAclForm(), commandRules: ['+get', '-get'] });
    expect(draft.commandRules).toEqual(['+get', '-get']);
  });
});

describe('aclCommandRuleDelta', () => {
  it('sorts one rule set into what the account gains and what it loses', () => {
    const delta = aclCommandRuleDelta(['-@all', '+@read', '+get'], ['-@all', '+@read', '+set']);
    expect(delta).toEqual({ added: ['+set'], removed: ['+get'], next: ['-@all', '+@read', '+set'] });
  });

  it('reads a reshuffled set as no change at all', () => {
    // The backend writes `-@all` and then the form's rules, so `+get +set` and
    // `+set +get` grant exactly the same commands. Saying "you changed the rules"
    // about a reorder would train the reader to wave the warning through.
    expect(aclCommandRuleDelta(['+get', '+set'], [' +set ', '+get', '+get'])).toEqual({
      added: [],
      removed: [],
      next: ['+set', '+get'],
    });
  });

  it('reports an emptied set as losing every rule it had', () => {
    const delta = aclCommandRuleDelta(['+@read', '+get'], []);
    expect(delta.removed).toEqual(['+@read', '+get']);
    expect(delta.added).toEqual([]);
    expect(delta.next).toEqual([]);
  });

  it('treats a new account as starting from nothing', () => {
    expect(aclCommandRuleDelta([], ['+@read'])).toEqual({
      added: ['+@read'],
      removed: [],
      next: ['+@read'],
    });
  });
});

describe('aclGrantsAllCommands', () => {
  it('names the one rule that hands over the whole command set', () => {
    expect(aclGrantsAllCommands(['+@all'])).toBe(true);
    // Command and category names are case-insensitive at the server.
    expect(aclGrantsAllCommands(['-@all', '+@ALL'])).toBe(true);
  });

  it('does not read a grant or a revoke of one category as everything', () => {
    expect(aclGrantsAllCommands(['+@read'])).toBe(false);
    expect(aclGrantsAllCommands(['-@all'])).toBe(false);
    expect(aclGrantsAllCommands(['+allcommands'])).toBe(false);
    expect(aclGrantsAllCommands([])).toBe(false);
  });

  it('lets a later revoke overrule the grant it follows', () => {
    // The server applies rules in the order it is given them, so a `+@all` that
    // `-@all` comes after has granted nothing.
    expect(aclGrantsAllCommands(['+@all', '-@all'])).toBe(false);
    expect(aclGrantsAllCommands(['-@all', '+@all'])).toBe(true);
  });
});

describe('aclGrantsNoCommands', () => {
  it('reads an empty set as no command at all', () => {
    expect(aclGrantsNoCommands([])).toBe(true);
    expect(aclGrantsNoCommands(['   '])).toBe(true);
  });

  it('reads a set of nothing but revokes as no command either', () => {
    expect(aclGrantsNoCommands(['-@all'])).toBe(true);
    expect(aclGrantsNoCommands(['-@all', '-get'])).toBe(true);
    expect(aclGrantsNoCommands(['-@all', '+@read'])).toBe(false);
    expect(aclGrantsNoCommands(['+get'])).toBe(false);
  });
});

describe('aclDeleteImpact', () => {
  it('counts only the connections running under the account, name for name', () => {
    // Redis spells account names case-sensitively, and `CLIENT LIST` hands back
    // exactly what the connection authenticated as, so `Alice` is somebody else.
    const impact = aclDeleteImpact(
      [
        connected({ id: '1', addr: '10.0.0.7:1', user: 'alice' }),
        connected({ id: '2', addr: '10.0.0.7:2', user: 'default' }),
        connected({ id: '3', addr: '10.0.0.9:3', user: 'Alice' }),
      ],
      'alice',
    );
    expect(impact).toEqual({ total: 1, addrs: ['10.0.0.7:1'], hidden: 0 });
  });

  it('names as many connections as the dialog has room for and counts the rest', () => {
    const many = Array.from({ length: ACL_CUT_PREVIEW + 2 }, (_, index) =>
      connected({ id: String(index), addr: `10.0.0.7:${index}`, user: 'alice' }),
    );
    const impact = aclDeleteImpact(many, 'alice');
    expect(impact.total).toBe(many.length);
    expect(impact.addrs).toEqual(many.slice(0, ACL_CUT_PREVIEW).map((client) => client.addr));
    expect(impact.hidden).toBe(2);
  });

  it('says there is nothing to cut when no connection is running under it', () => {
    expect(aclDeleteImpact([connected()], 'alice')).toEqual({ total: 0, addrs: [], hidden: 0 });
    expect(aclDeleteImpact([], 'alice')).toEqual({ total: 0, addrs: [], hidden: 0 });
  });
});

describe('validateAclForm', () => {
  const taken = ['default', 'alice'];

  it('asks for a name and refuses one the listing could not print back', () => {
    expect(validateAclForm(emptyAclForm(), taken, false).name).toBe('required');
    expect(validateAclForm({ ...emptyAclForm(), name: '  ' }, taken, false).name).toBe('required');
    expect(validateAclForm({ ...emptyAclForm(), name: 'two words' }, taken, false).name).toBe(
      'spaces',
    );
  });

  it('refuses a name already in use only when creating', () => {
    expect(validateAclForm({ ...emptyAclForm(), name: 'alice' }, taken, false).name).toBe('taken');
    expect(
      validateAclForm({ ...emptyAclForm(), name: 'alice' }, taken, true).name,
    ).toBeUndefined();
  });

  it('refuses a password on an account that logs in without one', () => {
    const errors = validateAclForm(
      { ...emptyAclForm(), name: 'bob', nopass: true, password: 's3cret' },
      taken,
      false,
    );
    expect(errors.password).toBe('withNopass');
  });

  it('names the rule that is not one', () => {
    const errors = validateAclForm(
      { ...emptyAclForm(), name: 'bob', commandRules: ['get'] },
      taken,
      false,
    );
    expect(errors.commandRules).toBe('get');
    // A bare sign asks for nothing, so it is not a rule either.
    expect(
      validateAclForm({ ...emptyAclForm(), name: 'bob', commandRules: ['+'] }, taken, false)
        .commandRules,
    ).toBe('+');
  });

  it('names a marker that is only a marker', () => {
    const errors = validateAclForm(
      { ...emptyAclForm(), name: 'bob', keyPatterns: ['~'], channelPatterns: ['&'] },
      taken,
      false,
    );
    expect(errors.keyPatterns).toBe('~');
    expect(errors.channelPatterns).toBe('&');
  });

  it('accepts a complete account', () => {
    const errors = validateAclForm(
      {
        name: 'bob',
        enabled: true,
        nopass: false,
        password: 's3cret',
        keyPatterns: ['~cache:*'],
        channelPatterns: ['&news'],
        commandRules: ['+@read', '-@dangerous'],
      },
      taken,
      false,
    );
    expect(errors).toEqual({});
  });
});

describe('categoryRules', () => {
  it('offers +@all first and every category once, in order', () => {
    expect(categoryRules(['write', 'read', 'admin'])).toEqual([
      '+@all',
      '+@admin',
      '+@read',
      '+@write',
    ]);
  });
});

describe('canDelete', () => {
  it('keeps the default account', () => {
    expect(canDelete('default')).toBe(false);
    expect(canDelete('alice')).toBe(true);
  });
});

describe('aclRulePreview', () => {
  it('shows every rule when the list is short enough', () => {
    expect(aclRulePreview(['+@read', '-@all'])).toEqual({ shown: ['+@read', '-@all'], hidden: 0 });
  });

  it('folds a longer list at the third rule and counts what it folded', () => {
    const rules = ['+@read', '-@all', '+get', '+set', '-flushall', '+hget'];
    expect(aclRulePreview(rules)).toEqual({
      shown: ['+@read', '-@all', '+get'],
      hidden: 3,
    });
  });

  it('says nothing rather than showing an empty chip', () => {
    expect(aclRulePreview([])).toEqual({ shown: [], hidden: 0 });
  });
});

describe('aclPasswordState', () => {
  it('reads the three states the column spells out', () => {
    expect(aclPasswordState(listed())).toBe('set');
    expect(aclPasswordState(listed({ passwordHashes: [] }))).toBe('none');
  });

  it('lets nopass win over the hashes a previous rule left behind', () => {
    expect(aclPasswordState(listed({ nopass: true }))).toBe('nopass');
  });
});

describe('aclSearchText', () => {
  it('carries the name, the flags and every rule the account grants', () => {
    expect(aclSearchText(listed({ flags: ['ALLKEYS'] }))).toBe(
      'alice allkeys cache:* news -@all +@read',
    );
  });
});

describe('filterAclUsers', () => {
  const users = [
    listed({ name: 'alice', keyPatterns: ['cache:*'] }),
    listed({
      name: 'bob',
      keyPatterns: [],
      channelPatterns: ['news'],
      commandRules: ['-@all', '+@write'],
    }),
  ];

  it('hands back the very array it was given when there is nothing to keep', () => {
    expect(filterAclUsers(users, '')).toBe(users);
    expect(filterAclUsers(users, '   ')).toBe(users);
  });

  it('finds an account by a rule as well as by its name', () => {
    expect(filterAclUsers(users, 'CACHE:')).toEqual([users[0]]);
    expect(filterAclUsers(users, '+@write')).toEqual([users[1]]);
    expect(filterAclUsers(users, 'bob')).toEqual([users[1]]);
  });

  it('says so when nothing matches', () => {
    expect(filterAclUsers(users, 'sentinel')).toHaveLength(0);
  });
});

describe('aclSheetRows', () => {
  const sheetLabels = {
    on: '启用',
    off: '停用',
    nopass: '无密码',
    passwordSet: '已设置',
    passwordNone: '未设置',
    none: '无',
  };

  it('writes the six columns the grid shows, spelled as the screen spells them', () => {
    const [row] = aclSheetRows([listed()], sheetLabels);
    expect(row).toEqual(['alice', '启用', '已设置', 'cache:*', 'news', '-@all, +@read']);
  });

  it('names the password state a nopass account reads as on screen', () => {
    const [row] = aclSheetRows([listed({ nopass: true, enabled: false })], sheetLabels);
    expect(row?.[1]).toBe('停用');
    expect(row?.[2]).toBe('无密码');
  });

  it('gives a folded column its whole list, which the fold hides for row height', () => {
    const rules = ['+@read', '-@all', '+get', '+set', '-flushall'];
    const [row] = aclSheetRows([listed({ commandRules: rules })], sheetLabels);
    expect(row?.[5]).toBe(rules.join(', '));
  });

  it('writes the panel\'s own "none" for an empty rule list', () => {
    const [row] = aclSheetRows([listed({ keyPatterns: [], channelPatterns: [] })], sheetLabels);
    expect(row?.[3]).toBe('无');
    expect(row?.[4]).toBe('无');
  });
});

describe('aclJson', () => {
  it('keeps every field the server reported, rules and hashes whole', () => {
    const [record] = JSON.parse(aclJson([listed({ flags: ['ALLKEYS'] })])) as Array<
      Record<string, unknown>
    >;
    expect(record).toEqual({
      name: 'alice',
      enabled: true,
      nopass: false,
      passwordHashes: ['#1ec1c26b'],
      keyPatterns: ['cache:*'],
      channelPatterns: ['news'],
      commandRules: ['-@all', '+@read'],
      flags: ['ALLKEYS'],
    });
  });

  it('ends the document with a newline and an empty list with an empty array', () => {
    expect(aclJson([])).toBe('[]\n');
    expect(aclJson([listed()])).toMatch(/\n$/);
  });
});
