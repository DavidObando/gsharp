package Website.Hero

import System

data class Release(Name string, Tag string?)

func label(release Release) string {
    if let tag = release.Tag {
        return "${release.Name} ($tag)"
    }
    return "${release.Name} (draft)"
}

let draft = Release("G#", nil)
let shipped = draft with { Tag = "v1.0" }
Console.WriteLine(label(draft))
Console.WriteLine(label(shipped))
