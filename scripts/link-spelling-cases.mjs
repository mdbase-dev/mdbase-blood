// Exact link text for a record rename or file move. The referrer sits beside
// the target, whose name replaces NAME (with its extension) or STEM.
const nbsp='\u00a0';
// Connect rewrites each of these when the target moves.
const markdown=[
  '[t](NAME)','[](NAME)','[t](./NAME)','[t](/Notes/NAME)','[t](../Notes/NAME)','![t](NAME)',
  '[t](NAME "T")',"[t](NAME 'T')",'[t](NAME  "T")','[t](NAME )','![t](NAME "T")',
  '[t](NAME#Part)','[t](NAME#Part%20two "T")','[t](NAME#^block "T")','[t](/Notes/NAME "T")','[t](NAME "a#b")',
  '[t](<NAME>)','[t](<NAME> "T")','[t](<NAME>  )','[t](<NAME#Part two> "T")','![t](<./NAME> "T")',
];
// The first parenthesis ends the link, even inside a title. A body keeps the
// rest as text, while a field no longer holds one complete link.
const cut=['[t](NAME (T))','[t](NAME "a (b) c")','[t](<NAME> "a (b) c")'];
const wiki=[
  '[[Notes/NAME]]','[[./NAME]]','[[/Notes/NAME]]','![[Notes/NAME]]','[[../Notes/NAME|t]]',
  '[[ Notes/NAME ]]','[[\tNotes/NAME\t|t]]','[['+nbsp+'Notes/NAME'+nbsp+']]','![[ ./NAME ]]',
  '[[ Notes/NAME #Part ]]','[[Notes/NAME # Part | t ]]','[[ Notes/NAME#^block|t]]','[[ Notes/NAME | a#b ]]',
];
const named=[
  '[[STEM]]','[[NAME]]','![[STEM]]','[[STEM|t]]','[[STEM#Part]]','![[STEM#^block|t]]','[[Notes/STEM]]','[t](STEM "T")',
  '[[ STEM ]]','[[ NAME ]]','![[ STEM ]]','[[ STEM | t ]]','[[STEM #Part]]','[[ STEM#^block | t ]]',
];
// These neither parse as links nor resolve to the target.
const ignored=[
  '`[t](NAME "T")`','`[[ Notes/NAME ]]`','\\[t](NAME "T")','[t]( NAME)','[t](NAME\t"T")',"[t](<NAME> 'T')",
  '[t](https://example.org/NAME "T")','[[Missing/NAME]]','[t](#NAME)','NAME',
];
const spell=(list,name)=>list.map(s=>s.replaceAll('NAME',name).replaceAll('STEM',name.replace(/\.[^.]+$/,'')));
export const recordLinks={
  rewritten:spell([...markdown,...wiki,...named],'B.md'),cut:spell(cut,'B.md'),untouched:spell(ignored,'B.md'),
};
// A bare wiki name selects records only, so it never follows an attachment.
export const fileLinks={
  rewritten:spell([...markdown,...wiki],'photo.png'),cut:spell(cut,'photo.png'),
  untouched:spell([...ignored,'![[NAME]]','[[NAME]]','![[ NAME |300]]','[[STEM]]'],'photo.png'),
};
