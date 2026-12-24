# Walking what main carries past the release

A scheduled pass walks the environment the product's sessions act on. Where
that environment runs a release behind main, what main carries past it is
walked on main itself, never read from code alone.

1. **Read the release.** `list_deliveries` names what each delivery target
   last received. Where the target the environment runs from reads a version
   main has moved past, `git log <version>..main` lists the commits in your
   range it lacks. Where it names no delivered target for the environment, or
   the environment follows main, walk the environment as it stands and stop
   here.
2. **Serve main.** For the surfaces those commits change, serve main on a
   server of your own in your pod, as the product's own document on running a
   checkout says (`search_docs` finds it).
3. **Walk it there**, at the pass's widths, each surface beside the sibling
   screens that draw the same parts.
4. **Clean up.** Once the walk is done, stop that server and delete its home
   and its clone.
5. **Record it.** The record's **Rotation** table marks each such surface
   *walked on main at ⟨commit⟩*, never *from code*. Only where your pod can't
   build the product, read such a surface from code, and say in the record
   why.
